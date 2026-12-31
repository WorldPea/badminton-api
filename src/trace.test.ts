import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { agentSettings, runAgent, type AgentSession, type FunctionTool, type TraceEvent } from './core/index.ts';

const settings = agentSettings({ baseUrl: 'https://example.test/v1', model: 'private-model', apiKey: 'private-key' });
const ask = (content = '私密消息') => [{ role: 'user', content }];
const tool = (name: string, properties = {}): FunctionTool => ({
  type: 'function',
  function: { name, description: '私密说明', parameters: { type: 'object', properties, required: [], additionalProperties: false } },
});
const call = (name: string, id = 'private-call-id', args = '{}') =>
  ({ id, type: 'function', function: { name, arguments: args } });
const answer = (calls: unknown[], usage?: unknown) =>
  Response.json({ id: 'private-response-id', usage, choices: [{ message: { content: '私密原文', tool_calls: calls } }] });

/** 依次返回给定的响应，元素为异常时模拟连接失败。 */
function replies(...list: (Response | Error)[]): typeof fetch {
  return async () => {
    const next = list.shift();
    if (next instanceof Response) return next;
    throw next ?? new Error('多余的模型请求');
  };
}

const echo = (execute: AgentSession<string>['execute'] = async () => ({ reply: 'ok' })): AgentSession<string> =>
  ({ instructions: '私密提示词', badReply: '无效调用', unavailable: '不可用', tools: () => [tool('echo', { text: {} })], execute });

/** 去掉每次都变化的字段和值为 undefined 的键，便于比较。 */
const steps = (events: TraceEvent[]) =>
  events.map(({ requestId, at, ms, ...step }) => JSON.parse(JSON.stringify(step)));

test('两轮请求共用关联 ID，按顺序记录轮次、工具、耗时和 token 用量', async () => {
  const events: TraceEvent[] = [];
  let looked = false;
  const reply = await runAgent(settings, ask(), {
    instructions: '测试', tools: () => [tool(looked ? 'show' : 'look')],
    async execute({ name }) {
      if (name === 'show') return { reply: 'done' };
      looked = true;
      await sleep(30);
      return { feedback: {} };
    },
  }, {
    send: replies(answer([call('look', 'a')], { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128 }),
      answer([call('show', 'b')])),
    trace: event => events.push(event),
  });
  assert.equal(reply, 'done');
  assert.deepEqual(steps(events), [
    { type: 'model', round: 1, outcome: 'ok', tool: 'look', usage: { inputTokens: 120, outputTokens: 8 } },
    { type: 'tool', round: 1, outcome: 'ok', tool: 'look' },
    { type: 'model', round: 2, outcome: 'ok', tool: 'show' },
    { type: 'tool', round: 2, outcome: 'ok', tool: 'show' },
    { type: 'request', rounds: 2, outcome: 'ok' },
  ]);
  assert.equal(new Set(events.map(e => e.requestId)).size, 1);
  assert.match(events[0].requestId, /^[\da-f-]{36}$/);
  assert.ok(events.every(e => Number.isInteger(e.ms) && e.ms >= 0 && !Number.isNaN(Date.parse(e.at))));
  assert.ok(events[1].ms >= 25);
  assert.ok(events[4].ms >= events[1].ms);
});

test('各类失败分别归类，原错误照常抛出，事件不含任何内容、标识或异常原文', async () => {
  const secret = '私密消息 13800138000';
  const boom = Object.assign(new Error('/private/path 订单私密异常'), { code: 'EPRIVATE' });
  const fail = async () => { throw boom; };
  const request = (outcome: string, rounds = 1) => ({ type: 'request', rounds, outcome });
  const model = (outcome: string, extra = {}) => ({ type: 'model', round: 1, outcome, ...extra });
  const usage = { inputTokens: 5 };
  const cases: [unknown, AgentSession<string>, (Response | Error)[], object, object[]][] = [
    [ask(secret), echo(), [], { code: 'sensitive' }, [request('invalid_input', 0)]],
    [ask(), { ...echo(), tools: () => { throw boom; } }, [], boom, [request('error', 0)]],
    [ask(), echo(), [boom], { message: '不可用' }, [model('unavailable', { reason: 'network' }), request('unavailable')]],
    [ask(), echo(), [new Response('私密响应', { status: 429 })], { message: '不可用' },
      [model('unavailable', { status: 429, reason: 'http_status' }), request('unavailable')]],
    [ask(), echo(), [new Response('私密响应')], { message: '不可用' }, [model('unavailable', { reason: 'invalid_body' }), request('unavailable')]],
    [ask(), echo(), [answer([call('private_tool')], { prompt_tokens: 5 })], { message: '无效调用' },
      [model('bad_reply', { usage, reason: 'unlisted_tool' }), request('bad_reply')]],
    [ask(), echo(), [answer([call('echo'), call('echo')])], { message: '无效调用' },
      [model('bad_reply', { reason: 'multi_tool' }), request('bad_reply')]],
    [ask(), echo(), [answer([call('echo', 'a', '{"private_field":1}')])], { message: '无效调用' },
      [model('bad_reply', { reason: 'extra_arg' }), request('bad_reply')]],
    [ask(), echo(fail), [answer([call('echo', 'private-call-id', '{"text":"私密参数"}')])], boom,
      [model('ok', { tool: 'echo' }), { type: 'tool', round: 1, outcome: 'tool_error', tool: 'echo' }, request('tool_error')]],
  ];
  for (const [raw, session, responses, error, expected] of cases) {
    const events: TraceEvent[] = [];
    const run = runAgent(settings, raw, session, { send: replies(...responses), trace: e => { events.push(e); } });
    await assert.rejects(run, error);
    if (error === boom) await run.catch(e => assert.equal(e, boom));
    assert.deepEqual(steps(events), expected);
    assert.doesNotMatch(JSON.stringify(events), /私密|private|EPRIVATE|13800138000|example\.test/i);
    const allowed = ['type', 'requestId', 'at', 'ms', 'round', 'rounds', 'outcome', 'tool', 'usage', 'status', 'reason'];
    for (const event of events) assert.deepEqual(Object.keys(event).filter(k => !allowed.includes(k)), []);
  }
});

test('重复调用 ID 记为回复不合格，三轮用尽记为 limit，成功结果的正文不进入事件', async () => {
  const events: TraceEvent[] = [];
  const trace = (e: TraceEvent) => { events.push(e); };
  const more = echo(async () => ({ feedback: { note: '私密摘要' } }));
  await assert.rejects(runAgent(settings, ask(), more, {
    send: replies(answer([call('echo', 'a')]), answer([call('echo', 'a')])), trace,
  }), { message: '无效调用' });
  assert.deepEqual(steps(events.splice(0)).slice(2), [
    { type: 'model', round: 2, outcome: 'bad_reply', reason: 'duplicate_id' }, { type: 'request', rounds: 2, outcome: 'bad_reply' },
  ]);
  await assert.rejects(runAgent(settings, ask(), more, {
    send: replies(...['a', 'b', 'c'].map(id => answer([call('echo', id)]))), trace,
  }), { code: 'limit' });
  assert.equal(events.length, 7);
  assert.deepEqual(steps(events).at(-1), { type: 'request', rounds: 3, outcome: 'limit' });
  await runAgent(settings, ask(), echo(async () => ({ reply: '私密结果' })), { send: replies(answer([call('echo')])), trace });
  assert.doesNotMatch(JSON.stringify(events), /私密|private/);
});

test('等待模型或执行工具时超过期限，均归为 timeout', async t => {
  for (const during of ['model', 'tool']) {
    const deadline = new AbortController();
    const timer = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    const events: TraceEvent[] = [];
    await assert.rejects(runAgent(settings, ask(), echo(async () => {
      deadline.abort();
      return { reply: '迟到' };
    }), {
      send: async () => {
        if (during === 'tool') return answer([call('echo')]);
        deadline.abort();
        throw deadline.signal.reason;
      },
      trace: e => { events.push(e); },
    }), { message: during === 'tool' ? '查询超时，请稍后再试。' : '不可用' });
    timer.mock.restore();
    assert.deepEqual(events.slice(-2).map(e => [e.type, e.outcome]), [[during, 'timeout'], ['request', 'timeout']]);
  }
});

test('用量只收非负整数的输入输出计数，缺失或异常时省略且不影响调用', async () => {
  for (const [usage, expected] of [
    [{ prompt_tokens: 0, completion_tokens: 3, note: '私密' }, { inputTokens: 0, outputTokens: 3 }],
    [{ prompt_tokens: 7, completion_tokens: '私密' }, { inputTokens: 7 }],
    [{ prompt_tokens: -1, completion_tokens: 1.5 }, undefined],
    ['私密', undefined], [null, undefined], [undefined, undefined],
  ]) {
    const events: TraceEvent[] = [];
    assert.equal(await runAgent(settings, ask(), echo(), {
      send: replies(answer([call('echo')], usage)), trace: e => { events.push(e); },
    }), 'ok');
    assert.deepEqual(steps(events)[0].usage, expected);
  }
});

test('并发请求交错执行时，各自的关联 ID、轮次和用量互不混淆', async () => {
  const events: TraceEvent[] = [];
  const total = 12;
  await Promise.all(Array.from({ length: total }, async (_, i) => {
    let rounds = 0;
    await runAgent(settings, ask(), {
      instructions: '测试', tools: () => [tool('tool_' + i)],
      async execute() {
        await sleep((total - i) % 4);
        return ++rounds > i % 3 ? { reply: i } : { feedback: {} };
      },
    }, {
      send: async () => {
        await sleep(i % 5);
        return answer([call('tool_' + i, 'id' + rounds)], { prompt_tokens: i, completion_tokens: rounds });
      },
      trace: e => { events.push(e); },
    });
  }));
  const groups = Object.values(Object.groupBy(events, e => e.requestId)) as TraceEvent[][];
  assert.equal(groups.length, total);
  const seen = groups.map(group => {
    const first = group[0];
    assert.ok(first.type === 'model');
    const i = Number(first.tool?.slice(5));
    const expected: object[] = [];
    for (let round = 1; round <= i % 3 + 1; round++) {
      expected.push(
        { type: 'model', round, outcome: 'ok', tool: 'tool_' + i, usage: { inputTokens: i, outputTokens: round - 1 } },
        { type: 'tool', round, outcome: 'ok', tool: 'tool_' + i });
    }
    assert.deepEqual(steps(group), [...expected, { type: 'request', rounds: i % 3 + 1, outcome: 'ok' }]);
    return i;
  });
  assert.equal(new Set(seen).size, total);
});

test('接收器抛错、拒绝或永不完成，都不改变结果、错误，也不拖住请求', async t => {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  const boom = new Error('业务错误');
  for (const trace of [
    () => { throw new Error('接收器故障'); },
    async () => { throw new Error('接收器故障'); },
    () => new Promise(() => {}),
    (event: any) => { for (const key of Object.keys(event)) delete event[key]; },
  ]) {
    assert.equal(await runAgent(settings, ask(), echo(), { send: replies(answer([call('echo')])), trace }), 'ok');
    await assert.rejects(runAgent(settings, ask(), echo(async () => { throw boom; }),
      { send: replies(answer([call('echo')])), trace }), e => e === boom);
  }
  await sleep(5);
  assert.deepEqual(unhandled, []);
});

function setEnv(name: string, value?: string) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** 在临时项目中加载源码，默认的追踪目录随之落在临时目录，不接触本机 data/。 */
function project(t: TestContext, value?: string, underRunner = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-trace-'));
  fs.cpSync(import.meta.dirname, path.join(root, 'src'), { recursive: true, filter: f => !f.endsWith('.test.ts') });
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  const { AGENT_TRACE, NODE_TEST_CONTEXT } = process.env;
  setEnv('AGENT_TRACE', value);
  // 默认模拟正常启动的服务，否则测试运行器的标记会让本机追踪始终关闭。
  setEnv('NODE_TEST_CONTEXT', underRunner ? 'child-v8' : undefined);
  t.after(() => {
    setEnv('AGENT_TRACE', AGENT_TRACE);
    setEnv('NODE_TEST_CONTEXT', NODE_TEST_CONTEXT);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root, dir: path.join(root, 'data/agent-traces'),
    load: (file: string) => import(pathToFileURL(path.join(root, 'src', file)).href),
  };
}

/** 写入在后台进行，等到指定数量的请求都已收尾再读取。 */
async function readTraces(dir: string, requests: number): Promise<{ text: string; events: TraceEvent[] }> {
  for (let i = 0; i < 200; i++) {
    const text = fs.existsSync(dir)
      ? fs.readdirSync(dir).sort().map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('') : '';
    if (text.split('"type":"request"').length > requests) {
      return { text, events: text.trimEnd().split('\n').map(line => JSON.parse(line)) };
    }
    await sleep(10);
  }
  throw new Error('追踪文件未按时写入');
}

test('未设置、不是 1 或在测试运行器中时，不创建目录和文件', async t => {
  for (const [value, underRunner] of [[undefined], [''], ['0'], ['true'], ['1', true]] as [string?, boolean?][]) {
    const { root, load } = project(t, value, underRunner);
    const core = await load('core/index.ts');
    assert.equal(await core.runAgent(settings, ask(), echo(), { send: replies(answer([call('echo')])) }), 'ok');
    await sleep(20);
    assert.equal(fs.existsSync(path.join(root, 'data')), false);
  }
});

test('AGENT_TRACE=1 时并发请求逐行追加到仅本人可读的当日文件，显式接收器优先', async t => {
  const { dir, load } = project(t, '1');
  const core = await load('core/index.ts');
  const events: TraceEvent[] = [];
  await core.runAgent(settings, ask(), echo(), { send: replies(answer([call('echo')])), trace: (e: TraceEvent) => events.push(e) });
  assert.equal(events.length, 3);
  await Promise.all(Array.from({ length: 10 }, () =>
    core.runAgent(settings, ask(), echo(), { send: replies(answer([call('echo')])) })));
  const saved = await readTraces(dir, 10);
  assert.equal(saved.events.length, 30);
  assert.ok(saved.events.every(e => e.requestId !== events[0].requestId));
  for (const group of Object.values(Object.groupBy(saved.events, e => e.requestId)))
    assert.deepEqual(group?.map(e => e.type), ['model', 'tool', 'request']);
  for (const file of fs.readdirSync(dir)) {
    assert.match(file, /^\d{4}-\d{2}-\d{2}\.jsonl$/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600);
  }
});

test('追踪目录无法写入时照常返回，恢复后继续记录', async t => {
  const { root, dir, load } = project(t, '1');
  const core = await load('core/index.ts');
  fs.writeFileSync(path.join(root, 'data'), '占位文件');
  const run = () => core.runAgent(settings, ask(), echo(), { send: replies(answer([call('echo')])) });
  assert.equal(await run(), 'ok');
  await sleep(50);
  assert.equal(fs.readFileSync(path.join(root, 'data'), 'utf8'), '占位文件');
  fs.rmSync(path.join(root, 'data'));
  assert.equal(await run(), 'ok');
  assert.equal((await readTraces(dir, 1)).events.length, 3);
});

test('笔记和订场助手无需改动即可记录，文件中没有关键词、笔记、场次或配置', async t => {
  const { root, dir, load } = project(t, '1');
  fs.writeFileSync(path.join(root, 'agent.local.json'), JSON.stringify({ baseUrl: 'http://localhost/v1', model: 'private-model' }));
  fs.mkdirSync(path.join(root, 'notes.local'));
  fs.writeFileSync(path.join(root, 'notes.local/私密标题.md'), '私密关键词和笔记正文');

  const fetchMock = t.mock.method(globalThis, 'fetch',
    replies(answer([call('searchNotes', 'a', '{"term":"私密关键词"}')])));
  const notes = await (await load('modules/knowledge.ts')).createKnowledgeModule().reply(ask('查私密关键词'));
  assert.match(notes.text, /笔记正文/);
  assert.equal(fetchMock.mock.callCount(), 1);

  const { agentReply } = await load('agent.ts');
  const { DEFAULT_CONFIG } = await load('config.ts');
  const plan = { date: '2026-12-26', window: ['14:00', '16:00'], courts: ['B7'], courtsNeeded: 1 };
  const now = Date.parse('2026-12-22T10:30:00+08:00');
  const reads = { matrix: async () => { throw new Error('私密场馆异常'); }, quote: async () => null };
  await assert.rejects(agentReply(settings, DEFAULT_CONFIG, ask('订 B7'), {
    reads, now, send: replies(answer([call('queryAvailableCourts', 'b', JSON.stringify(plan))])),
  }), /未能确认完整场次/);
  assert.deepEqual(await agentReply(settings, DEFAULT_CONFIG, ask('查任务'), {
    reads, now, send: replies(answer([call('listTasks', 'c')])),
  }), { action: 'tasks' });

  const { text, events } = await readTraces(dir, 3);
  assert.deepEqual(events.map(e => [e.type, 'tool' in e ? e.tool : undefined, e.outcome]), [
    ['model', 'searchNotes', 'ok'], ['tool', 'searchNotes', 'ok'], ['request', undefined, 'ok'],
    ['model', 'queryAvailableCourts', 'ok'], ['tool', 'queryAvailableCourts', 'tool_error'], ['request', undefined, 'tool_error'],
    ['model', 'listTasks', 'ok'], ['tool', 'listTasks', 'ok'], ['request', undefined, 'ok'],
  ]);
  assert.doesNotMatch(text, /私密|private|B7|2026-12-26|localhost|example\.test|agent-trace-/);
});

test('跨日自动清理超过 30 天的旧追踪文件，保留近期追踪文件与无关文件', async t => {
  const { dir, load } = project(t, '1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '2020-01-01.jsonl'), '{"old":true}\n');
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep');
  const { pruneExpiredTraces } = await load('core/trace.ts');
  await pruneExpiredTraces(dir, '2026-12-31', 30);
  assert.equal(fs.existsSync(path.join(dir, '2020-01-01.jsonl')), false);
  assert.equal(fs.existsSync(path.join(dir, 'keep.txt')), true);
});
