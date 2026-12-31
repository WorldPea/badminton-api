import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

const main = { baseUrl: 'https://main.invalid/v1', model: 'main-model', apiKey: 'main-secret' };
const local = { baseUrl: 'http://127.0.0.1:9/v1', model: 'local-model' };
const other = { baseUrl: 'https://other.invalid/v1', model: 'other-model', apiKey: 'other-secret' };
const multi = { defaultProfile: 'main', profiles: { main, local, other }, moduleProfiles: { knowledge: 'local' } };
const secrets = /main-secret|other-secret|main-model|local-model|other-model|invalid\/v1|127\.0\.0\.1:9|apiKey|baseUrl|profile/i;

const coreError = { message: '助手暂时不可用，请稍后再试。' };
const bookingError = { message: '订场助手暂时不可用，请稍后再试或使用主页面订场。' };

/** 在临时目录复制一份源码，配置文件也只在其中读写，不接触本机真实配置。 */
async function project(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-models-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(import.meta.dirname, path.join(root, 'src'), { recursive: true, filter: f => !f.endsWith('.test.ts') });
  fs.cpSync(path.resolve(import.meta.dirname, '../public'), path.join(root, 'public'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  const load = (file: string) => import(pathToFileURL(path.join(root, 'src', file)).href);
  const save = (config: unknown) =>
    fs.writeFileSync(path.join(root, 'agent.local.json'), typeof config === 'string' ? config : JSON.stringify(config));
  const core: typeof import('./core/index.ts') = await load('core/index.ts');
  const booking: typeof import('./agent/index.ts') = await load('agent/index.ts');
  const { setKnownModuleIds }: typeof import('./core/models.ts') = await load('core/models.ts');
  return { root, load, save, core, booking, setKnownModuleIds };
}

test('原有单模型配置无需修改，所有模块共用，多余字段照旧忽略', async t => {
  const { save, core, booking } = await project(t);
  for (const config of [main, { ...main, note: '旧文件中的备注' }]) {
    save(config);
    const expected = core.agentSettings(main);
    assert.deepEqual(core.loadAgentSettings(), expected);
    for (const id of ['knowledge', 'mcp']) assert.deepEqual(core.loadAgentSettings(id), expected);
    assert.deepEqual(booking.loadAgentSettings(), expected);
  }
  for (const config of ['main-secret 不是 JSON', 'null', '[]', { ...main, apiKey: '' }, { ...main, model: ' ' }]) {
    save(config);
    assert.throws(() => core.loadAgentSettings(), coreError);
    assert.throws(() => core.loadAgentSettings('knowledge'), coreError);
    assert.throws(() => booking.loadAgentSettings(), bookingError);
  }
});

test('按模块选择配置，未指定的使用默认配置，修改后下次读取生效', async t => {
  const { save, core, booking } = await project(t);
  save(multi);
  assert.deepEqual(core.loadAgentSettings(), core.agentSettings(main));
  assert.deepEqual(booking.loadAgentSettings(), core.agentSettings(main));
  assert.deepEqual(core.loadAgentSettings('knowledge'), core.agentSettings(local));
  assert.equal(core.loadAgentSettings('knowledge').apiKey, '');

  save({ ...multi, moduleProfiles: { badminton: 'other' } });
  assert.deepEqual(booking.loadAgentSettings(), core.agentSettings(other));
  assert.deepEqual(core.loadAgentSettings('knowledge'), core.agentSettings(main));

  // 核心不限定模块名称，新业务写上自己的标识即可使用独立配置。
  assert.deepEqual(core.loadAgentSettings('mcp'), core.agentSettings(main));
  save({ ...multi, moduleProfiles: { knowledge: 'local', mcp: 'other' } });
  assert.deepEqual(core.loadAgentSettings('mcp'), core.agentSettings(other));
  assert.deepEqual(core.loadAgentSettings('knowledge'), core.agentSettings(local));
  assert.deepEqual(booking.loadAgentSettings(), core.agentSettings(main));
  for (const id of ['constructor', '__proto__']) assert.deepEqual(core.loadAgentSettings(id), core.agentSettings(main));

  save({ defaultProfile: 'main', profiles: { main } });
  assert.deepEqual(core.loadAgentSettings('knowledge'), core.agentSettings(main));
});

test('所选配置缺失或无效时拒绝，不回退到可用的默认配置，也不借用其他密钥', async t => {
  const { save, core, booking } = await project(t);
  const { apiKey, ...remoteWithoutKey } = other;
  const invalid: unknown[] = [null, 'main', [main], {}, remoteWithoutKey, { ...other, apiKey: '' }, { ...other, apiKey: 42 },
    { ...other, model: '' }, { ...other, baseUrl: 'http://other.invalid/v1' }, { ...other, baseUrl: 'https://u:p@other.invalid/v1' }];
  for (const profile of invalid) {
    save({ ...multi, profiles: { main, local: profile } });
    assert.throws(() => core.loadAgentSettings('knowledge'), coreError);
    // 其他模块选中的配置有效，不受影响。
    assert.deepEqual(booking.loadAgentSettings(), core.agentSettings(main));
  }
  for (const name of ['missing', '', null, 42, ['main'], 'constructor', '__proto__']) {
    save({ ...multi, moduleProfiles: { knowledge: name } });
    assert.throws(() => core.loadAgentSettings('knowledge'), coreError);
    save({ ...multi, defaultProfile: name, moduleProfiles: { knowledge: 'local' } });
    assert.throws(() => core.loadAgentSettings(), coreError);
    assert.throws(() => booking.loadAgentSettings(), bookingError);
    assert.deepEqual(core.loadAgentSettings('knowledge'), core.agentSettings(local));
  }
});

test('多模型结构写错或与旧结构混用时全部拒绝，不猜测用哪份配置', async t => {
  const { save, core, booking } = await project(t);
  for (const config of [
    { ...multi, ...main }, { ...main, profiles: { main } }, { ...main, moduleProfiles: { knowledge: 'local' } },
    { ...multi, apiKey: 'main-secret' }, { ...multi, moduleProfile: { knowledge: 'local' } },
    { ...multi, moduleProfiles: null }, { ...multi, moduleProfiles: ['local'] },
    { ...multi, profiles: null }, { ...multi, profiles: [main] }, { defaultProfile: 'main' },
  ]) {
    save(config);
    assert.throws(() => core.loadAgentSettings(), coreError);
    assert.throws(() => core.loadAgentSettings('knowledge'), coreError);
    assert.throws(() => booking.loadAgentSettings(), bookingError);
  }
});

test('提供注册表后，未注册的模块标识使所有业务拒绝读取，已注册的不受限制', async t => {
  const { save, core, booking, setKnownModuleIds } = await project(t);
  const typo = { ...multi, moduleProfiles: { knowlege: 'local' } };
  save(typo);
  // 单独使用核心时不限定标识。
  assert.deepEqual(core.loadAgentSettings('knowledge'), core.agentSettings(main));

  const ids = ['badminton', 'knowledge', 'mcp'];
  setKnownModuleIds(ids);
  ids.push('knowlege'); // 登记后外部再改数组不起作用。
  for (const moduleProfiles of [typo.moduleProfiles, { knowledge: 'local', knowlege: 'local' }, { Knowledge: 'local' },
    { 'knowledge ': 'local' }, { '': 'local' }, { constructor: 'local' }, JSON.parse('{"__proto__":"local"}')]) {
    save({ ...multi, moduleProfiles });
    assert.throws(() => core.loadAgentSettings(), coreError);
    assert.throws(() => core.loadAgentSettings('knowledge'), coreError);
    assert.throws(() => booking.loadAgentSettings(), bookingError);
  }

  save({ ...multi, moduleProfiles: { knowledge: 'local', mcp: 'other' } });
  assert.deepEqual(core.loadAgentSettings('knowledge'), core.agentSettings(local));
  assert.deepEqual(core.loadAgentSettings('mcp'), core.agentSettings(other));
  assert.deepEqual(booking.loadAgentSettings(), core.agentSettings(main));
  save(main);
  assert.deepEqual(core.loadAgentSettings('knowledge'), core.agentSettings(main));
});

/** 启动临时项目的 HTTP 入口。模型请求全部由 respond 模拟，不发往网络。 */
async function app(t: TestContext, { config = multi as unknown, badminton = true } = {}) {
  const { root, load, save } = await project(t);
  save(config);
  fs.writeFileSync(path.join(root, 'modules.local.json'), JSON.stringify({ modules: { badminton, knowledge: true } }));
  const logs: unknown[] = [];
  for (const method of ['log', 'warn', 'error'] as const) t.mock.method(console, method, (...args: unknown[]) => { logs.push(args); });

  const sent: { url: string; model: string; auth: string | null; body: string }[] = [];
  const mock = { respond: async (): Promise<Response | void> => {} };
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string | URL, options: RequestInit) => {
    const body = String(options.body);
    const input = JSON.parse(body);
    sent.push({ url: String(url), model: input.model, auth: new Headers(options.headers).get('authorization'), body });
    const custom = await mock.respond();
    if (custom) return custom;
    const notes = input.tools.some((tool: any) => tool.function.name === 'searchNotes');
    return Response.json({ choices: [{ message: { tool_calls: [{ id: 'call1', type: 'function',
      function: { name: notes ? 'ask' : 'listTasks', arguments: '{}' } }] } }] });
  });

  let server!: http.Server;
  const listen = http.Server.prototype.listen;
  const intercept = t.mock.method(http.Server.prototype, 'listen', function (this: http.Server) {
    server = this;
    return listen.call(this, { port: 0, host: '127.0.0.1' });
  });
  await load('server.ts');
  intercept.mock.restore();
  t.after(() => { server.close(); });
  if (!server.listening) await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const ask = async (query: string, extra = {}) => {
    const res = await realFetch(`http://127.0.0.1:${addr.port}/api/agent${query}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: '你好' }], ...extra }),
    });
    const text = await res.text();
    assert.doesNotMatch(text, secrets);
    return { status: res.status, text };
  };
  const get = (route: string) => realFetch(`http://127.0.0.1:${addr.port}${route}`);
  return { save, sent, mock, ask, get, logs };
}

const toMain = { url: main.baseUrl + '/chat/completions', model: main.model, auth: 'Bearer ' + main.apiKey };
const toLocal = { url: local.baseUrl + '/chat/completions', model: local.model, auth: null };
const target = ({ url, model, auth }: typeof toMain | typeof toLocal) => ({ url, model, auth });

test('两个模块并行请求时各用各的地址、模型和密钥，回复与日志不含配置', async t => {
  const { sent, mock, ask, logs } = await app(t);
  // 等全部请求都到达后才回复，保证它们确实同时在途。
  const gate = Promise.withResolvers<void>();
  mock.respond = async () => {
    if (sent.length === 6) gate.resolve();
    await gate.promise;
  };
  const queries = ['?module=badminton', '?module=knowledge', '', '?module=knowledge', '?module=badminton', '?module=knowledge'];
  const replies = await Promise.all(queries.map(query => ask(query)));
  assert.deepEqual(replies.map(r => r.status), queries.map(() => 200));
  for (const { body, ...request } of sent) {
    assert.deepEqual(request, body.includes('searchNotes') ? toLocal : toMain);
    assert.doesNotMatch(body, /secret|apiKey|baseUrl|profile/i);
  }
  assert.equal(sent.filter(r => r.auth === null).length, 3);
  assert.doesNotMatch(JSON.stringify(logs), secrets);
});

test('客户请求不能指定模型、地址或配置名，未启用的模块名被拒绝', async t => {
  const { sent, ask } = await app(t);
  for (const extra of [{ model: 'x' }, { baseUrl: 'https://x.invalid' }, { apiKey: 'x' }, { profile: 'main' },
    { defaultProfile: 'main' }, { moduleProfiles: { knowledge: 'main' } }, { moduleId: 'badminton' }]) {
    assert.equal((await ask('?module=knowledge', extra)).status, 400);
  }
  for (const query of ['?module=main', '?module=local', '?module=__proto__', '?module=', '?module=knowledge&module=badminton']) {
    assert.equal((await ask(query)).status, 404);
  }
  assert.equal(sent.length, 0);
  // 其余查询参数不会被读取，仍按服务端配置请求。
  const query = '?module=knowledge&model=x&profile=main&defaultProfile=main&moduleId=badminton&baseUrl=https://x.invalid&apiKey=x';
  assert.equal((await ask(query)).status, 200);
  assert.deepEqual(sent.map(target), [toLocal]);
});

test('配置有误时不发请求，模型服务失败时不改用另一个地址', async t => {
  const { save, sent, mock, ask, logs } = await app(t);
  save({ ...multi, moduleProfiles: { knowledge: 'missing' } });
  assert.deepEqual(await ask('?module=knowledge'), { status: 400, text: JSON.stringify({ error: coreError.message }) });
  assert.equal(sent.length, 0);

  save(multi);
  for (const respond of [
    async () => { throw new Error('main-secret https://main.invalid/v1'); },
    async () => new Response('main-secret', { status: 401 }),
    async () => new Response('main-secret'),
  ]) {
    mock.respond = respond;
    for (const [module, expected, message] of [
      ['knowledge', toLocal, coreError.message], ['badminton', toMain, bookingError.message],
    ] as const) {
      sent.length = 0;
      assert.deepEqual(JSON.parse((await ask('?module=' + module)).text), { error: message });
      assert.deepEqual(sent.map(target), [expected]);
    }
  }
  assert.doesNotMatch(JSON.stringify(logs), secrets);
});

test('服务端用注册表拦下拼错的模块名，不影响启动和任务接口，改正后无需重启', async t => {
  const { save, sent, ask, get, logs } = await app(t, { config: { ...multi, moduleProfiles: { knowlege: 'local' } } });
  assert.equal((await get('/api/modules')).status, 200);
  const { tasks } = await (await get('/api/tasks')).json();
  assert.deepEqual(tasks, []);
  assert.deepEqual(JSON.parse((await ask('?module=knowledge')).text), { error: coreError.message });
  assert.deepEqual(JSON.parse((await ask('?module=badminton')).text), { error: bookingError.message });
  assert.equal(sent.length, 0);
  assert.doesNotMatch(JSON.stringify(logs), secrets);

  save(multi);
  assert.equal((await ask('?module=knowledge')).status, 200);
  assert.deepEqual(sent.map(target), [toLocal]);
});

test('可以为已注册但未启用的模块保留配置', async t => {
  const { sent, ask } = await app(t, {
    config: { ...multi, moduleProfiles: { badminton: 'other', knowledge: 'local' } }, badminton: false,
  });
  assert.equal((await ask('?module=badminton')).status, 404);
  assert.equal((await ask('?module=knowledge')).status, 200);
  assert.deepEqual(sent.map(target), [toLocal]);
});

test('同一 HTTP 入口按业务和问题选择回复模式，客户端不能自行放开文字回复', async t => {
  const { sent, ask, mock, get } = await app(t);
  const natural = '我可以帮你查余场、试算卡价，也能准备订场和捡漏方案，提交前由你确认。';
  const answer = (content: string) => Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] });
  const message = (content: string) => ({ messages: [{ role: 'user', content }] });
  mock.respond = async () => answer(natural);

  const help = await ask('', message('你能做什么'));
  assert.equal(help.status, 200);
  assert.deepEqual(JSON.parse(help.text), { action: 'text', text: natural });
  const request = JSON.parse(sent[0].body);
  assert.equal(request.tool_choice, 'auto');
  assert.ok(request.tools.some((t: any) => t.function.name === 'getCapabilities'));
  assert.equal((await ask('?module=knowledge', message('你能做什么'))).status, 400);
  assert.equal((await ask('?module=badminton&tool_choice=auto', message('你好，帮我订场'))).status, 400);
  assert.deepEqual(sent.map(r => JSON.parse(r.body).tool_choice), ['auto', 'required', 'required']);
  assert.deepEqual(sent.map(target), [toMain, toLocal, toMain]);

  assert.equal((await ask('', { ...message('帮我订场'), tool_choice: 'auto' })).status, 400);
  assert.equal(sent.length, 3);
  mock.respond = async () => answer('你好，' + main.apiKey);
  assert.equal((await ask('', message('你好'))).status, 400);
  assert.deepEqual((await (await get('/api/tasks')).json()).tasks, []);
});

test('询问能力时只读取一次模型响应，误选场馆工具不会展示地址或掩盖协议错误', async t => {
  const { ask, mock } = await app(t);
  let clones = 0;
  const query = async (args: string, id = 'test') => {
    mock.respond = async () => {
      const response = Response.json({ choices: [{ finish_reason: 'tool_calls', message: {
        content: '已提交', tool_calls: [{ type: 'function', id, function: { name: 'getStadiumInfo', arguments: args } }],
      } }] });
      const clone = response.clone.bind(response);
      response.clone = () => { clones++; return clone(); };
      return response;
    };
    return ask('', { messages: [{ role: 'user', content: '你能做什么' }] });
  };
  const reply = await query('{}');
  assert.equal(reply.status, 200);
  assert.equal(JSON.parse(reply.text).action, 'text');
  assert.match(reply.text, /预约|订场/);
  assert.doesNotMatch(reply.text, /已提交|stadium/);
  assert.equal((await query('{"confirm":true}')).status, 400);
  assert.equal((await query('{')).status, 400);
  assert.equal((await query('{}', '')).status, 400);
  assert.equal(clones, 0);
});

test('thinking 配置可显式为第三方兼容网关关闭或开启思考模式，非法取值拒绝', async t => {
  const { save, core } = await project(t);
  save({ ...main, thinking: 'invalid' });
  assert.throws(() => core.loadAgentSettings(), coreError);

  const bodies: any[] = [];
  const send: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: {
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{}' } }],
    } }] });
  };
  const session = {
    instructions: 'test',
    tools: () => [{ type: 'function' as const, function: { name: 't', description: 'd', parameters: { type: 'object' as const, properties: {}, required: [], additionalProperties: false as const } } }],
    execute: async () => ({ reply: 'ok' }),
  };

  // 第三方域名显式设 disabled 时下发 thinking: { type: 'disabled' }
  await core.runAgent(core.agentSettings({ ...main, thinking: 'disabled' }), [{ role: 'user', content: 'hi' }], session, { send });
  assert.deepEqual(bodies.at(-1).thinking, { type: 'disabled' });

  // DeepSeek 官方域名显式设 enabled 时不下发禁用参数
  await core.runAgent(core.agentSettings({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-reasoner', apiKey: 'k', thinking: 'enabled' }), [{ role: 'user', content: 'hi' }], session, { send });
  assert.equal(bodies.at(-1).thinking, undefined);
});
