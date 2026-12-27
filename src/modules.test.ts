import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { enabledModules } from './modules.ts';

function workspace(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-modules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('订场目录迁移后，三个旧入口仍指向同一套助手和模块工厂', async () => {
  const agent = await import('./modules/badminton/agent/index.ts');
  for (const entry of [await import('./agent.ts'), await import('./agent/index.ts')]) {
    assert.equal(entry.agentReply, agent.agentReply);
    assert.equal(entry.agentSettings, agent.agentSettings);
    assert.equal(entry.loadAgentSettings, agent.loadAgentSettings);
    assert.equal(entry.makeDraft, agent.makeDraft);
  }
  const legacy = await import('./modules/badminton.ts');
  assert.equal(legacy.createBadmintonModule, (await import('./modules/badminton/index.ts')).createBadmintonModule);
});

test('不设模块配置时延续原行为，显式配置只启用白名单中打开的模块', t => {
  const file = pathToFileURL(path.join(workspace(t), 'modules.local.json'));
  assert.deepEqual(enabledModules(file), ['badminton']);
  fs.writeFileSync(file, JSON.stringify({ modules: { knowledge: true } }));
  assert.deepEqual(enabledModules(file), ['knowledge']);
  for (const content of ['{', 'null', '{}', '{"modules":[]}', '{"modules":{"badminton":"false"}}',
    '{"modules":{"badminton":false}}', '{"modules":{"constructor":true}}', '{"modules":{"other":true}}']) {
    fs.writeFileSync(file, content);
    assert.throws(() => enabledModules(file));
  }
});

function setEnv(name: string, value?: string) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** 用独立的临时项目启动真实 HTTP 入口。只开笔记时，物理移除整个订场模块及其依赖。 */
async function testApp(t: TestContext, withBooking: boolean, existingData = false, tracing = false) {
  const dir = workspace(t);
  // 不受外部环境影响。开启追踪时还要去掉测试运行器的标记，文件只会写进上面的临时目录。
  const { AGENT_TRACE, NODE_TEST_CONTEXT } = process.env;
  setEnv('AGENT_TRACE', tracing ? '1' : undefined);
  if (tracing) setEnv('NODE_TEST_CONTEXT');
  t.after(() => {
    setEnv('AGENT_TRACE', AGENT_TRACE);
    setEnv('NODE_TEST_CONTEXT', NODE_TEST_CONTEXT);
  });
  const src = path.join(dir, 'src');
  fs.mkdirSync(src);
  if (withBooking) {
    fs.cpSync(import.meta.dirname, src, { recursive: true, filter: f => !f.endsWith('.test.ts') });
  } else {
    for (const f of ['core', 'modules.ts', 'modules/knowledge.ts', 'server.ts']) {
      fs.cpSync(path.join(import.meta.dirname, f), path.join(src, f), { recursive: true });
    }
  }
  fs.cpSync(path.resolve(import.meta.dirname, '../public'), path.join(dir, 'public'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(dir, 'modules.local.json'), JSON.stringify({
    modules: { knowledge: true, badminton: withBooking },
  }));
  fs.writeFileSync(path.join(dir, 'agent.local.json'), JSON.stringify({
    baseUrl: 'https://mock.invalid/v1', model: 'offline', apiKey: 'test-only-key',
  }));
  fs.mkdirSync(path.join(dir, 'notes.local'));
  fs.writeFileSync(path.join(dir, 'notes.local', '复习.md'), '# 周末复习\n清单包含向量检索和本地标记 X47。');
  if (existingData) {
    fs.mkdirSync(path.join(dir, 'data'));
    fs.writeFileSync(path.join(dir, 'data/tasks.json'), '[{"status":"waiting","id":"offline-task"}]');
    fs.writeFileSync(path.join(dir, 'data/credentials.json'), 'invalid-fixture');
  }

  const requests: string[][] = [];
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string | URL, options: RequestInit) => {
    assert.equal(String(url), 'https://mock.invalid/v1/chat/completions');
    const input = JSON.parse(String(options.body));
    const names = input.tools.map((tool: any) => tool.function.name);
    requests.push(names);
    assert.doesNotMatch(JSON.stringify(input), /X47|test-only-key/);
    const notes = names.includes('searchNotes');
    const call = { name: notes ? 'searchNotes' : 'listTasks', arguments: notes ? '{"term":"向量检索"}' : '{}' };
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: {
      role: 'assistant', tool_calls: [{ id: 'call1', type: 'function', function: call }],
    } }] });
  });
  let server!: http.Server;
  const listen = http.Server.prototype.listen;
  const intercept = t.mock.method(http.Server.prototype, 'listen', function (this: http.Server) {
    server = this;
    return listen.call(this, { port: 0, host: '127.0.0.1' });
  });
  t.mock.method(console, 'log', t.diagnostic.bind(t));
  await import(pathToFileURL(path.join(src, 'server.ts')).href);
  intercept.mock.restore();
  t.after(() => { server.close(); });
  if (!server.listening) await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const request = (route: string, data?: unknown) => realFetch('http://127.0.0.1:' + addr.port + route,
    data ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {});
  return { request, dir, requests };
}

const search = { messages: [{ role: 'user', content: '查找向量检索笔记' }] };

test('仅启用笔记可以在没有订场代码和数据的目录独立启动、查笔记，不能访问订场功能', async t => {
  const { request, dir, requests } = await testApp(t, false);
  const info = await (await request('/api/modules')).json();
  assert.deepEqual(info.modules.map((m: any) => m.id), ['knowledge']);
  assert.doesNotMatch(JSON.stringify(info), /test-only-key|apiKey|mock.invalid|badminton|notes\.local/);
  for (const page of ['/', '/index.html']) {
    const html = await (await request(page)).text();
    assert.match(html, /assistant\.js/);
    assert.doesNotMatch(html, /订场|抢场|\/app\.js|\/tasks\.js|\/agent\.js/);
  }
  for (const route of ['/api/state', '/api/tasks', '/api/orders', '/api/matrix', '/app.js', '/tasks.js',
    '/agent.js', '/agent.local.json', '/modules.local.json', '/notes.local/复习.md']) {
    assert.equal((await request(route)).status, 404, route);
  }
  for (const route of ['/api/book', '/api/task', '/api/task/cancel', '/api/cancel', '/api/config',
    '/api/agent/config', '/api/agent?module=badminton', '/api/agent?module=unknown',
    '/api/agent?module=knowledge&module=badminton']) {
    assert.ok((await request(route, search)).status >= 400, route);
  }
  assert.equal((await request('/api/agent', { ...search, model: 'client-supplied' })).status, 400);
  assert.equal(requests.length, 0);
  for (const route of ['/api/agent', '/api/agent?module=knowledge']) {
    const result = await (await request(route, search)).json();
    assert.equal(result.action, 'text');
    assert.match(result.text, /X47/);
  }
  assert.equal(requests.length, 2);
  assert.ok(requests.every(tools => tools.includes('searchNotes') && !tools.includes('prepareBooking')));
  assert.equal(fs.existsSync(path.join(dir, 'data')), false);
});

test('同时启用两个业务时保持原首页与默认对话，按请求隔离工具集合', async t => {
  const { request, requests } = await testApp(t, true);
  assert.match(await (await request('/')).text(), /订场助手/);
  assert.match(await (await request('/assistant.html')).text(), /assistant\.js/);
  const data = await (await request('/api/modules')).json();
  assert.deepEqual(data.modules.map((m: any) => m.id).sort(), ['badminton', 'knowledge']);
  const original = await (await request('/api/agent', { messages:[{role:'user',content:'查任务'}] })).json();
  assert.deepEqual(original, { action: 'tasks' });
  const notes = await (await request('/api/agent?module=knowledge', search)).json();
  assert.equal(notes.action, 'text');
  assert.match(notes.text, /X47/);
  assert.equal(requests.length, 2);
  assert.ok(requests[0].includes('prepareBooking') && !requests[0].includes('searchNotes'));
  assert.ok(requests[1].includes('searchNotes') && !requests[1].includes('prepareBooking'));
});

test('停用订场后已有任务文件仅触发提示，不启动、不改写，笔记查询仍可用', async t => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (message: string) => warnings.push(message));
  const { request, dir } = await testApp(t, false, true);
  assert.ok(warnings.some(w => w.includes('不会恢复或执行')));
  assert.doesNotMatch(warnings.join(' '), /offline-task|invalid-fixture/);
  assert.equal((await request('/api/tasks')).status, 404);
  assert.equal((await request('/api/agent', search)).status, 200);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'data')).sort(), ['credentials.json', 'tasks.json']);
  assert.equal(fs.readFileSync(path.join(dir, 'data/tasks.json'), 'utf8'), '[{"status":"waiting","id":"offline-task"}]');
  assert.equal(fs.readFileSync(path.join(dir, 'data/credentials.json'), 'utf8'), 'invalid-fixture');
});

for (const existingData of [false, true]) {
  test(`停用订场并开启追踪，${existingData ? '已有订场数据保持原样' : '没有订场数据'}时只新增脱敏的追踪文件`, async t => {
    t.mock.method(console, 'warn', () => {});
    const { request, dir } = await testApp(t, false, existingData, true);
    const data = path.join(dir, 'data');
    const before = existingData ? ['credentials.json', 'tasks.json'] : [];
    const contents = () => before.map(f => fs.readFileSync(path.join(data, f), 'utf8'));
    const original = contents();
    const reply = await (await request('/api/agent', search)).json();
    assert.match(reply.text, /X47/);

    // 追踪在后台写入，等到请求收尾事件落盘。
    const traces = path.join(data, 'agent-traces');
    let text = '';
    for (let i = 0; i < 200 && !text.includes('"type":"request"'); i++) {
      await sleep(10);
      if (fs.existsSync(traces)) text = fs.readdirSync(traces).map(f => fs.readFileSync(path.join(traces, f), 'utf8')).join('');
    }
    const events = text.trimEnd().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(events.map(({ requestId, at, ms, ...step }) => step), [
      { type: 'model', round: 1, outcome: 'ok', tool: 'searchNotes' },
      { type: 'tool', round: 1, outcome: 'ok', tool: 'searchNotes' },
      { type: 'request', rounds: 1, outcome: 'ok' },
    ]);
    assert.doesNotMatch(text, /X47|向量检索|复习|test-only-key|offline|mock\.invalid|call1|agent-modules-/);
    assert.deepEqual(fs.readdirSync(data).sort(), ['agent-traces', ...before]);
    assert.deepEqual(contents(), original);
  });
}
