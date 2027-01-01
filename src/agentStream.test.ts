import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, mock, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { localAnswer } from './modules/badminton/agent/conversation.ts';
import { safeAnswer } from './modules/badminton/agent/textGuard.ts';

/**
 * 在临时目录里启动真实 HTTP 入口。模型是本机随机端口上的假服务，场馆接口换成假对象，不访问外部。
 */
const plan = { date: '2099-12-19', window: ['14:00', '16:00'], courts: ['B7', 'B4'], courtsNeeded: 2, maxPrice: 400 };
const watchPlan = { operation: 'new', mode: 'watch', ...plan, watchText: '捡漏' };
const previewPlan = { operation: 'new', mode: 'preview', ...plan, maxPrice: undefined };
const modifyDate = { operation: 'modify', date: '2099-12-26' };
const opening = '2099-12-19 14-16 点，按 B7、B4 要两块，原价不超过 400 元，捡漏';
const question = '捡漏是什么';
const answer = '捡漏会按间隔反复查询别人退出的场地。直到截止时间为止！要不要我准备一份方案？';

type Answer = (res: http.ServerResponse) => unknown;
/** 待返回的模型回复，按请求顺序取用。 */
const answers: Answer[] = [];
const model = { bodies: [] as string[], active: 0, cancelled: 0 };
const api: Record<string, (...args: any[]) => Promise<unknown>> = {};
let dir = '';
let port = 0;
const servers: http.Server[] = [];

const choice = (message: unknown, finish_reason = 'stop') => ({ choices: [{ finish_reason, message }] });
const text = (content: string): Answer => res => res.setHeader('Content-Type', 'application/json').end(JSON.stringify(choice({ role: 'assistant', content })));
const call = (name: string, args: unknown = {}): Answer => res => res.setHeader('Content-Type', 'application/json').end(JSON.stringify(
  choice({ tool_calls: [{ id: 'id-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')));
const deltas = (...parts: string[]) => parts.map(content => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`).join('');
const finish = `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
/** 逐段发送流式正文，gate 返回后才发下一段。 */
const stream = (parts: (string | Buffer)[], gate: (index: number) => unknown = () => new Promise(setImmediate)): Answer => async res => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const [i, part] of parts.entries()) {
    if (i) await gate(i);
    if (res.destroyed) return;
    res.write(part);
  }
  res.end();
};
const never = () => new Promise<never>(() => {});

type Reply = {
  status: number; headers: http.IncomingHttpHeaders; raw: string; destroy: () => void;
  events: () => { event: string; data: string }[]; until: (ready: () => boolean) => Promise<void>; ended: Promise<Reply>;
};

/** 发出一次请求，保留收到的每个字节。 */
function open(route: string, body: unknown, headers: Record<string, string> = {}): Reply {
  const chunks: Buffer[] = [];
  const request = http.request({ host: '127.0.0.1', port, path: route, method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } });
  const out: Reply = {
    status: 0, headers: {}, raw: '',
    destroy: () => { request.destroy(); },
    events: () => out.raw.split('\n\n').slice(0, -1).map(block => {
      const found = /^event: (\w+)\ndata: (.*)$/.exec(block) ?? assert.fail(block);
      return { event: found[1], data: found[2] };
    }),
    async until(ready: () => boolean) {
      for (let i = 0; i < 500 && !ready(); i++) await sleep(2);
      assert.ok(ready(), '等待超时：' + out.raw);
    },
    ended: undefined as unknown as Promise<Reply>,
  };
  out.ended = new Promise((resolve, reject) => {
    request.on('error', reject);
    request.on('response', response => {
      out.status = response.statusCode!;
      out.headers = response.headers;
      response.on('data', (part: Buffer) => { chunks.push(part); out.raw = Buffer.concat(chunks).toString(); });
      response.on('end', () => resolve(out));
      response.on('error', reject);
    });
  });
  out.ended.catch(() => {});
  request.end(JSON.stringify(body));
  return out;
}

let ids = 0;
const newId = () => 'stream-session-' + ++ids;
const sse = { Accept: 'text/event-stream, application/json' };
const talk = (content: string, id?: string, headers: Record<string, string> = sse, route = '/api/agent') =>
  open(route, { messages: [{ role: 'user', content }] }, { ...headers, ...(id ? { 'X-Agent-Session': id } : {}) });
const json = async (content: string, id: string, ...replies: Answer[]): Promise<any> => {
  answers.push(...replies);
  return JSON.parse((await talk(content, id, {}).ended).raw);
};
const stop = async (id: string) => JSON.parse((await open('/api/agent/stop', { session: id }).ended).raw);
const names = (out: Reply) => out.events().map(e => e.event);
/** 流里最后一个事件的内容，没有最终结果时为 undefined。 */
const result = (out: Reply) => out.events().find(e => e.event === 'result')?.data;
const settled = async () => {
  for (let i = 0; i < 250 && model.active; i++) await sleep(2);
  assert.equal(model.active, 0, '还有没结束的模型请求');
};
const timers = () => process.getActiveResourcesInfo().filter(name => name === 'Timeout').length;

before(async t => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-stream-'));
  const src = path.join(dir, 'src');
  fs.cpSync(import.meta.dirname, src, { recursive: true, filter: f => !f.endsWith('.test.ts') });
  fs.cpSync(path.resolve(import.meta.dirname, '../public'), path.join(dir, 'public'), { recursive: true });
  (globalThis as any).__agentStreamApi = api;
  fs.writeFileSync(path.join(src, 'api.ts'), 'export const createApi = () => (globalThis as any).__agentStreamApi;\n');
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data/credentials.json'), '{"xCentreToken":"fake","c":"fake"}');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(dir, 'modules.local.json'), '{"modules":{"badminton":true,"knowledge":true}}');
  fs.mkdirSync(path.join(dir, 'notes.local'));
  fs.writeFileSync(path.join(dir, 'notes.local/复习.md'), '# 周末复习\n清单包含向量检索。');

  const upstream = http.createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    model.bodies.push(raw);
    model.active++;
    res.on('close', () => { model.active--; if (!res.writableFinished) model.cancelled++; });
    await (answers.shift() ?? (r => r.writeHead(500).end()))(res);
  });
  servers.push(upstream);
  await once(upstream.listen(0, '127.0.0.1'), 'listening');
  const base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  fs.writeFileSync(path.join(dir, 'agent.local.json'), JSON.stringify({ baseUrl: base, model: 'offline', apiKey: 'fake' }));
  const realFetch = globalThis.fetch;
  mock.method(globalThis, 'fetch', (url: string | URL, options: RequestInit) => {
    assert.equal(String(url), base + '/chat/completions', '只能访问假模型');
    return realFetch(url, options);
  });
  const listen = http.Server.prototype.listen;
  const intercept = mock.method(http.Server.prototype, 'listen', function (this: http.Server) {
    servers.push(this);
    return listen.call(this, { port: 0, host: '127.0.0.1' });
  });
  mock.method(console, 'log', t.diagnostic.bind(t));
  await import(pathToFileURL(path.join(src, 'server.ts')).href);
  intercept.mock.restore();
  const server = servers.at(-1)!;
  if (!server.listening) await once(server, 'listening');
  port = (server.address() as AddressInfo).port;
});
beforeEach(() => {
  answers.length = 0;
  Object.assign(model, { bodies: [], cancelled: 0 });
  for (const key of Object.keys(api)) delete api[key];
  api.matrixPrice = async () => ({ records: ['B7', 'B4'].map(name => ({ name, rowList: [14, 15].map(h => ({
    startTime: h + ':00', endTime: h + 1 + ':00', price: 10000, inventory: 1, inSell: 'AVALIABLE_FOR_SALE', reserveId: name + h, pieceId: h, commodityId: 'sku', curUserOrder: null,
  })) })) });
});
after(() => {
  mock.restoreAll();
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('没有明确接受 SSE 的客户端仍得到原来的 JSON，发给模型的请求也不变', async () => {
  for (const accept of [undefined, 'application/json', '*/*', 'text/*', 'text/event-streams', 'text/event-stream;q=0, application/json', 'application/json, text/plain;q=0.5']) {
    answers.push(text(answer));
    const out = await talk(question, newId(), accept === undefined ? {} : { Accept: accept }).ended;
    assert.equal(out.raw, JSON.stringify({ action: 'text', text: answer }), accept);
    const { date, connection, 'keep-alive': _, 'transfer-encoding': __, ...headers } = out.headers;
    assert.deepEqual([out.status, headers], [200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }]);
    const body = JSON.parse(model.bodies.at(-1)!);
    assert.deepEqual([Object.keys(body), body.stream], [['model', 'messages', 'tools', 'tool_choice', 'stream'], false]);
  }
  for (const accept of ['text/event-stream', 'application/json, Text/Event-Stream;q=0.9']) {
    answers.push(text(answer));
    const out = await talk(question, newId(), { Accept: accept }).ended;
    assert.deepEqual([out.status, out.headers['content-type'], out.headers['cache-control']], [200, 'text/event-stream; charset=utf-8', 'no-store']);
  }
});

test('流式最终结果与 JSON 返回逐字节一致，出错时提示和状态码也一致', async () => {
  const fail: Answer = res => res.writeHead(500).end();
  const cases: [string, string, ...Answer[]][] = [
    ['普通回答', question, text(answer)],
    ['没通过检查', question, text('已帮你挂好捡漏。')],
    ['查看功能', '你能做什么', call('getCapabilities')],
    ['追问', '帮我订场', call('ask', { field: 'date' })],
    ['查看任务', '查任务', call('listTasks')],
    ['方案', opening, call('prepareWatchTask', plan)],
    ['试算', '试算 2099-12-19 14-16 点 B7、B4 两块', call('previewBooking', { ...plan, maxPrice: undefined })],
    ['模型不可用', question, fail],
    ['业务时模型不可用', '帮我订场', fail],
    ['格式错误', '帮我订场', res => res.end('不是 JSON')],
    ['敏感信息', '电话 13800000000'],
  ];
  for (const [name, content, ...replies] of cases) {
    answers.push(...replies);
    const plain = await talk(content, newId(), {}).ended;
    answers.push(...replies);
    const out = await talk(content, newId()).ended;
    const events = out.events();
    const last = events.pop()!;
    assert.equal(out.status, 200);
    assert.ok(events.every(e => e.event === 'progress' || e.event === 'delta'), name);
    if (plain.status === 200) assert.deepEqual([last.event, last.data], ['result', plain.raw], name);
    else assert.deepEqual([last.event, JSON.parse(last.data)], ['error', { ...JSON.parse(plain.raw), status: plain.status }], name);
  }
});

test('来源、模块和请求格式不对时，流式请求同样得到 JSON 错误', async () => {
  const body = { messages: [{ role: 'user', content: question }] };
  for (const [status, route, data, headers] of [
    [403, '/api/agent', body, { Origin: 'http://evil.invalid' }], [403, '/api/agent/stop', { session: newId() }, { Origin: 'http://evil.invalid' }],
    [404, '/api/agent?module=other', body, {}], [400, '/api/agent', { ...body, stream: true }, {}],
    [400, '/api/agent', body, { 'X-Agent-Session': 'bad id' }], [400, '/api/agent/stop', { session: 'bad id' }, {}], [400, '/api/agent/stop', {}, {}],
  ] as [number, string, unknown, Record<string, string>][]) {
    const out = await open(route, data, { ...sse, ...headers }).ended;
    assert.deepEqual([out.status, out.headers['content-type']], [status, 'application/json; charset=utf-8'], route);
    assert.ok(JSON.parse(out.raw).error);
  }
  assert.equal(model.bodies.length, 0);
});

test('choice 在写流式响应头前严格校验类型、会话、模块和请求键', async () => {
  const messages = [{ role: 'user', content: '20:00–22:00' }];
  const headers = { ...sse, 'X-Agent-Session': newId() };
  for (const [route, body, h] of [
    ...[null, 3, false, {}, ['x'], '', 'a b', 'x'.repeat(65)].map(choice => ['/api/agent', { messages, choice }, headers] as const),
    ['/api/agent', { messages, choice: 'c:2', confirm: true }, headers],
    ['/api/agent', { messages, choice: 'c:2' }, sse],
    ['/api/agent?module=knowledge', { messages, choice: 'c:2' }, headers],
    ['/api/agent', { choice: 'c:2' }, headers],
    ['/api/agent', [], headers],
  ] as const) {
    const out = await open(route, body, h).ended;
    assert.equal(out.status, 400);
    assert.match(out.headers['content-type']!, /^application\/json/);
  }
  assert.equal(model.bodies.length, 0);
});

test('JSON 和 SSE 可交叉选择同一会话的时段，点击和重放都不发给模型', async () => {
  const messages = (content: string) => [{ role: 'user', content }];
  for (const streamFirst of [true, false]) {
    const headers = { 'X-Agent-Session': newId() };
    answers.push(call('planBooking', { ...watchPlan, window: ['08:00','10:00'] }));
    const first = await talk(opening.replace('14-16', '8到10'), headers['X-Agent-Session'], streamFirst ? sse : {}).ended;
    const ask = JSON.parse(streamFirst ? result(first)! : first.raw);
    assert.equal(ask.options?.length, 2);
    const option = ask.options[1];
    const body = { messages: messages(option.text), choice: option.choiceId };
    const send = async () => {
      const res = await open('/api/agent', body, streamFirst ? headers : { ...headers, ...sse }).ended;
      assert.equal(res.status, 200);
      if (!streamFirst) assert.deepEqual(names(res), ['progress','result']);
      return JSON.parse(streamFirst ? res.raw : result(res)!);
    };
    const selected = await send();
    assert.equal(selected.action, 'watch');
    assert.deepEqual(selected.params.window, ['20:00','22:00']);
    assert.match((await send()).text, /过期/);
  }
  assert.equal(model.bodies.length, 2);
});

test('普通回答边生成边发出通过检查的整句，最终结果是全文', async () => {
  let go = () => {};
  answers.push(stream([deltas('捡漏会按间隔反复', '查询别人退出的场地。直到'), deltas('截止时间为止！要不要我'), deltas('准备一份方案？') + finish], () => new Promise<void>(resolve => { go = resolve; })));
  const out = talk(question, newId());
  await out.until(() => names(out).includes('delta'));
  assert.deepEqual(out.events(), [
    { event: 'progress', data: '{"stage":"accepted"}' }, { event: 'progress', data: '{"stage":"model"}' },
    { event: 'delta', data: '{"text":"捡漏会按间隔反复查询别人退出的场地。"}' },
  ]);
  go();
  await out.until(() => names(out).length === 4);
  go();
  await out.ended;
  assert.deepEqual(names(out), ['progress', 'progress', 'delta', 'delta', 'delta', 'result']);
  assert.equal(out.events().filter(e => e.event === 'delta').map(e => JSON.parse(e.data).text).join(''), answer);
  assert.equal(result(out), JSON.stringify({ action: 'text', text: answer }));
  assert.equal(JSON.parse(model.bodies[0]).stream, true);
});

test('没通过检查的句子不出现在任何已发送的字节里，上游从任意位置切开都一样', async () => {
  const bad = '已经帮你把场订好了';
  const body = Buffer.from(deltas('捡漏会反复查询。', bad + '，', '请放心！', '还想了解捡漏的什么？') + finish);
  const local = JSON.stringify({ action: 'text', text: localAnswer('modes') });
  const id = newId();
  let shown = 0;
  for (let cut = 1; cut < body.length; cut++) {
    answers.push(stream([body.subarray(0, cut), body.subarray(cut)]));
    const out = await talk(question, id).ended;
    assert.ok(!/帮你把|订好|放心|想了解/.test(out.raw), out.raw);
    assert.equal(result(out), local);
    const parts = out.events().filter(e => e.event === 'delta').map(e => JSON.parse(e.data).text);
    assert.ok(parts.length <= 1 && parts.every(part => part === '捡漏会反复查询。' && safeAnswer(part, 'modes')));
    shown += parts.length;
  }
  assert.ok(shown > 0);
});

test('订场、任务和报价只发进度与最终结果，不展示模型写的文字', async () => {
  api.optimumDiscount = async () => ({ discountItems: [] });
  const cases: [string, string[], ...Answer[]][] = [
    ['帮我订场', ['accepted', 'model'], call('ask', { field: 'date' })],
    ['查订单', ['accepted', 'model'], call('listOrders')],
    [opening, ['accepted', 'model'], call('planBooking', watchPlan)],
    ['试算 2099-12-19 14-16 点 B7、B4 两块', ['accepted', 'model', 'inventory'], call('planBooking', previewPlan)],
    ['试算 2099-12-19 14-16 点 B7、B4 两块的卡价', ['accepted', 'model', 'inventory', 'quote'],
      call('planBooking', { ...previewPlan, needQuote: true })],
  ];
  for (const [content, stages, ...replies] of cases) {
    answers.push(...replies);
    const out = await talk(content, newId()).ended;
    const events = out.events();
    assert.equal(events.pop()!.event, 'result');
    // 固定阶段名之外不带任何内容。
    assert.deepEqual(events, stages.map(stage => ({ event: 'progress', data: JSON.stringify({ stage }) })), content);
  }
  // 模型不调用工具、直接写文字时按错误处理，文字不外传。
  answers.push(text('周六下午还有两块空场。'));
  const out = await talk('周六下午有场吗', newId()).ended;
  assert.doesNotMatch(out.raw, /两块空场/);
  assert.equal(names(out).at(-1), 'error');
  assert.ok(model.bodies.every(body => JSON.parse(body).stream === false));
});

test('笔记模块只有开始和最终结果', async () => {
  const notes = '/api/agent?module=knowledge';
  answers.push(call('searchNotes', { term: '向量检索' }));
  const plain = await talk('查找向量检索笔记', undefined, {}, notes).ended;
  answers.push(call('searchNotes', { term: '向量检索' }));
  const out = await talk('查找向量检索笔记', undefined, sse, notes).ended;
  assert.deepEqual(out.events(), [{ event: 'progress', data: '{"stage":"accepted"}' }, { event: 'result', data: plain.raw }]);
  assert.match(plain.raw, /向量检索/);
});

test('笔记助手停止或关闭页面，正在等待的模型请求也断开', async () => {
  for (const headers of [sse, {}]) {
    const count = model.bodies.length;
    const cancelled = model.cancelled;
    answers.push(never);
    const out = talk('查一下笔记', undefined, headers, '/api/agent?module=knowledge');
    await out.until(() => model.bodies.length > count);
    out.destroy();
    await settled();
    assert.equal(model.cancelled, cancelled + 1);
  }
});

test('上游流中断或格式错误按原有口径报错，不改用半截文字，也不重试', async () => {
  answers.push(res => res.writeHead(500).end());
  const expected = (await talk(question, newId()).ended).events().at(-1);
  const partial = deltas('捡漏会反复查询。', '直到');
  for (const broken of [
    stream([partial]), stream([partial + 'data: {坏\n\n']),
    (async res => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(partial); await sleep(5); res.destroy(); }) as Answer,
  ]) {
    const before = model.bodies.length;
    answers.push(broken);
    const out = await talk(question, newId()).ended;
    assert.deepEqual(out.events().at(-1), expected);
    assert.equal(result(out), undefined);
    assert.equal(model.bodies.length, before + 1);
  }
  await settled();
});

/** 已有方案和一轮普通问答的会话。 */
async function prepared() {
  const id = newId();
  await json(opening, id, call('planBooking', watchPlan));
  return id;
}
const draft = async (id: string) => (await json('只改间隔为15秒', id)).params;

test('关闭页面后立即取消模型请求，不再查询场次，不写会话，也没有残留的定时器', async () => {
  const idle = timers();
  // 生成到一半时断开。
  const chatId = await prepared();
  answers.push(stream([deltas('捡漏会反复查询。'), finish], never));
  const chat = talk(question, chatId);
  await chat.until(() => names(chat).includes('delta'));
  chat.destroy();
  await settled();
  assert.equal(model.cancelled, 1);
  await json('再详细一点', chatId, call('ask', { field: 'date' }));
  assert.equal(JSON.parse(model.bodies.at(-1)!).tool_choice, 'required', '没有完成的问答不进入上下文');

  // 等待模型决定时断开，两种返回方式一样。
  for (const headers of [sse, {}] as Record<string, string>[]) {
    const id = await prepared();
    answers.push(never);
    const count = model.bodies.length;
    const out = talk('改到 2099-12-26', id, headers);
    await out.until(() => model.bodies.length > count);
    out.destroy();
    await settled();
    assert.equal((await draft(id)).date, plan.date, '草稿不变');
  }

  // 查场次时断开：已经发出的查询撤不回来，但不再向模型要结果，也不查报价。
  let release = () => {};
  const matrix = api.matrixPrice;
  let quotes = 0;
  api.optimumDiscount = async () => { quotes++; return { discountItems: [] }; };
  api.matrixPrice = async (...args) => { await new Promise<void>(resolve => { release = resolve; }); return matrix(...args); };
  answers.push(call('planBooking', previewPlan));
  const before = model.bodies.length;
  const out = talk('试算 2099-12-19 14-16 点 B7、B4 两块', newId());
  await out.until(() => out.raw.includes('inventory'));
  out.destroy();
  await sleep(10);
  release();
  await sleep(20);
  assert.deepEqual([model.bodies.length - before, quotes], [1, 0]);

  // 还在排队的请求直接放弃，不会向模型发出。
  api.matrixPrice = matrix;
  const id = await prepared();
  let done = () => {};
  answers.push(async res => { await new Promise<void>(resolve => { done = resolve; }); call('planBooking', modifyDate)(res); });
  const count = model.bodies.length;
  const first = talk('改到 2099-12-26', id);
  await first.until(() => model.bodies.length > count);
  const queued = talk('改到 2099-12-27', id);
  await queued.until(() => names(queued).length === 1);
  queued.destroy();
  await sleep(5);
  done();
  assert.equal(JSON.parse(result(await first.ended)!).params.date, '2099-12-26');
  assert.equal((await draft(id)).date, '2099-12-26');
  assert.equal(model.bodies.length, count + 1);
  await settled();
  assert.equal(timers(), idle);
});

test('停止后不再发送任何事件，服务端草稿不变，普通问答的上下文也不变', async () => {
  const id = await prepared();
  await json(question, id, text(answer));
  answers.push(stream([deltas('捡漏任务会反复查询。'), deltas('直到截止时间为止。') + finish], never));
  const chat = talk('再详细一点', id);
  await chat.until(() => names(chat).includes('delta'));
  const shown = chat.raw;
  assert.deepEqual(await stop(id), { stopped: true });
  assert.equal((await chat.ended).raw, shown, '停止后直接结束，不发最终结果和错误');
  await settled();

  answers.push(never);
  const change = talk('改到 2099-12-26', id);
  await change.until(() => names(change).length === 2);
  assert.deepEqual(await stop(id), { stopped: true });
  await change.ended;
  assert.deepEqual(names(change), ['progress', 'progress']);
  assert.equal((await draft(id)).date, plan.date);
});

test('同会话停止涵盖执行中和排队的请求，不影响其他会话', async () => {
  const id = await prepared();
  const other = await prepared();
  const count = model.bodies.length;
  answers.push(never, never);
  const first = talk('改到 2099-12-26', id);
  await first.until(() => model.bodies.length === count + 1);
  const separate = talk('改到 2099-12-27', other);
  await separate.until(() => model.bodies.length === count + 2);
  const queued = talk('改到 2099-12-28', id);
  await queued.until(() => names(queued).length === 1);
  try {
    const stopping = stop(id);
    await first.until(() => model.cancelled === 1);
    assert.deepEqual(await stopping, { stopped: true });
    assert.equal(result(await first.ended), undefined);
    assert.equal(result(await queued.ended), undefined);
    assert.equal(model.bodies.length, count + 2);
    assert.equal(model.active, 1);
    assert.equal((await draft(id)).date, plan.date);
    assert.deepEqual(await stop(id), { stopped: false });
    assert.deepEqual(await stop(other), { stopped: true });
    await separate.ended;
    await settled();
  } finally {
    first.destroy();
    queued.destroy();
    separate.destroy();
  }
});

test('处理完才收到停止时如实说明，结果照常可用', async () => {
  const id = await prepared();
  answers.push(call('planBooking', modifyDate));
  const out = await talk('改到 2099-12-26', id).ended;
  assert.equal(JSON.parse(result(out)!).params.date, '2099-12-26');
  assert.deepEqual(await stop(id), { stopped: false });
  assert.deepEqual(await stop(newId()), { stopped: false });
  assert.equal((await draft(id)).date, '2099-12-26');
});

test('停止与完成同时发生时，停止结果、收到的事件和服务端草稿始终一致', async () => {
  const seen = { true: 0, false: 0 };
  for (let i = 0; i < 80; i++) {
    const id = await prepared();
    // 两边几乎同时发生，先后由调度决定。
    answers.push(async res => {
      for (let n = 0; n < i % 8; n++) await new Promise(setImmediate);
      call('planBooking', modifyDate)(res);
    });
    const count = model.bodies.length;
    const out = talk('改到 2099-12-26', id);
    while (model.bodies.length === count) await new Promise(setImmediate);
    for (let n = 0; n < i % 5; n++) await new Promise(setImmediate);
    const { stopped } = await stop(id);
    await out.ended;
    seen[String(stopped) as 'true' | 'false']++;
    assert.equal(result(out) === undefined, stopped);
    assert.ok(!names(out).includes('error'));
    assert.equal((await draft(id)).date, stopped ? plan.date : '2099-12-26');
  }
  assert.ok(seen.true > 0 && seen.false > 0, JSON.stringify(seen));
  await settled();
});

test('停止和断开都不影响建单请求', async () => {
  const id = newId();
  const steps: string[] = [];
  let release = () => {};
  api.myInfo = async () => ({ mobile: '13800000000' });
  api.matrixPrice = async () => { steps.push('查场'); await new Promise<void>(resolve => { release = resolve; }); steps.push('继续'); return { records: [] }; };
  const body = { ...plan, mobile: '13800000000', confirm: true };
  const book = open('/api/book', body);
  await book.until(() => steps.length === 1);
  assert.deepEqual(await stop(id), { stopped: false });
  release();
  assert.match((await book.ended).raw, /没凑够想要的场次/, '停止没有打断提交');

  const closed = open('/api/book', body);
  await closed.until(() => steps.length === 3);
  closed.destroy();
  await sleep(10);
  release();
  await sleep(10);
  assert.deepEqual(steps, ['查场', '继续', '查场', '继续'], '页面关闭后，已提交的请求照原来的方式处理完');
});

test('手改原价上限与普通问答各自保存，互不覆盖', async () => {
  const id = await prepared();
  await json(question, id, text(answer));
  assert.equal((await open('/api/agent/max-price', { session: id, maxPrice: 380 }).ended).raw, '{"maxPrice":380}');
  await json('再详细一点', id, text(answer));
  assert.equal(JSON.parse(model.bodies.at(-1)!).tool_choice, 'auto', '改上限不影响接着追问');
  const { maxPrice, intervalMs } = await draft(id);
  assert.deepEqual([maxPrice, intervalMs], [380, 15000]);
  assert.equal(fs.existsSync(path.join(dir, 'data/tasks.json')), false);
});

test('两个页面都能加载流式脚本', async () => {
  for (const page of ['/', '/assistant.html']) {
    const response = await new Promise<string>(resolve => http.get({ host: '127.0.0.1', port, path: page }, async res => {
      let raw = '';
      for await (const part of res) raw += part;
      resolve(raw);
    }));
    assert.match(response, /src="\/stream\.js"/);
  }
  const status = await new Promise(resolve => http.get({ host: '127.0.0.1', port, path: '/stream.js' }, res => { res.resume(); resolve(res.statusCode); }));
  assert.equal(status, 200);
});
