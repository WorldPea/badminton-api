import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentSettings, runAgent, type AgentSession, type FunctionTool, type TraceEvent } from './core/index.ts';

const settings = agentSettings({ baseUrl: 'https://example.test/v1', model: 'demo', apiKey: 'test-key' });
const messages = [{ role: 'user', content: '你好' }];
const badReply = '无效回复';
const unavailable = '不可用';
const text = '你好，我可以帮你查场地🏸。提交前由你确认。';

const tool = (name: string): FunctionTool => ({
  type: 'function',
  function: { name, description: name, parameters: { type: 'object', properties: { word: { type: 'string' } }, required: [], additionalProperties: false } },
});
const chunk = (delta: unknown, finish_reason: unknown = null, extra = {}) => ({ choices: [{ index: 0, delta, finish_reason }], ...extra });
const sse = (...items: unknown[]) => items.map(item => `data: ${typeof item === 'string' ? item : JSON.stringify(item)}\n\n`).join('');
const headers = { 'Content-Type': 'text/event-stream; charset=utf-8' };

/** 按给定的字节位置切开响应体。 */
function stream(body: string | Uint8Array, ...cuts: number[]) {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  const edges = [0, ...cuts, bytes.length];
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 1; i < edges.length; i++) controller.enqueue(bytes.slice(edges[i - 1], edges[i]));
      controller.close();
    },
  }), { headers });
}

function setup(next: Response | (() => Response | Promise<Response>), extra: Partial<AgentSession<unknown>> = {}, config = settings) {
  const bodies: string[] = [];
  const partial: string[] = [];
  const executed: unknown[] = [];
  const events: TraceEvent[] = [];
  const session: AgentSession<unknown> = {
    instructions: '测试', badReply, unavailable, tools: () => [tool('look')],
    execute: async ({ name, args }) => { executed.push([name, args]); return { reply: '工具结果' }; },
    onText: content => ({ action: 'text', text: content }),
    onPartial: content => { partial.push(content); },
    ...extra,
  };
  const run = (signal?: AbortSignal) => runAgent(config, messages, session, {
    signal, trace: e => { events.push(e); },
    send: async (_, options) => { bodies.push(String(options?.body)); return typeof next === 'function' ? next() : next; },
  });
  const steps = () => events.map(({ requestId, at, ms, ...step }) => JSON.parse(JSON.stringify(step)));
  return { run, bodies, partial, executed, steps };
}

test('只有首轮文字回答提供 onPartial 时才用流式请求，其余请求体逐字节不变', async () => {
  const legacy = JSON.stringify({
    model: 'demo', messages: [{ role: 'system', content: '测试' }, ...messages], tools: [tool('look')], tool_choice: 'auto', stream: false,
  });
  const plain = setup(Response.json({ choices: [{ message: { content: text } }] }), { onPartial: undefined });
  await plain.run();
  assert.deepEqual(plain.bodies, [legacy]);

  let round = 0;
  const f = setup(() => round++ ? Response.json({ choices: [{ message: { tool_calls: [{ id: 'b', type: 'function', function: { name: 'look', arguments: '{}' } }] } }] })
    : stream(sse(chunk({ tool_calls: [{ index: 0, id: 'a', function: { name: 'look', arguments: '{}' } }] }, 'tool_calls'), '[DONE]')),
  { execute: async () => round > 1 ? { reply: '好' } : { feedback: {} } });
  assert.equal(await f.run(), '好');
  assert.equal(f.bodies[0], legacy.replace('"stream":false', '"stream":true'));
  assert.equal(JSON.parse(f.bodies[1]).stream, false, '后续轮次仍不用流式');
});

test('在每个字节处切开都得到同样的正文和用量，兼容 CRLF、注释、其他字段和多字节字符', async () => {
  const items = [
    chunk({ role: 'assistant', content: '' }), ...[...text].map(c => chunk({ content: c })), chunk({ content: null }, 'stop'),
    { choices: [], usage: { prompt_tokens: 9, completion_tokens: 4 } }, '[DONE]',
  ];
  for (const newline of ['\n', '\r\n', '\r']) {
    const body = (': 保持连接\n\nevent: message\nid: 1\n' + sse(...items)).replaceAll('\n', newline);
    const size = new TextEncoder().encode(body).length;
    for (let cut = 1; cut < size; cut++) {
      const f = setup(stream(body, cut));
      assert.deepEqual(await f.run(), { action: 'text', text }, `${JSON.stringify(newline)} ${cut}`);
      assert.deepEqual(f.steps()[0], { type: 'model', round: 1, outcome: 'ok', usage: { inputTokens: 9, outputTokens: 4 } });
      assert.equal(f.partial.at(-1), text);
    }
  }
  const bytes = setup(stream(sse(...items), ...Array.from({ length: new TextEncoder().encode(sse(...items)).length - 1 }, (_, i) => i + 1)));
  assert.deepEqual(await bytes.run(), { action: 'text', text }, '每段只有一个字节');
});

test('分块的工具调用拼成一个再校验，正文不放出，也不当成答复', async () => {
  const word = '向量 "检索"\n';
  const args = JSON.stringify({ word });
  const calls: [string, unknown[]][] = [
    ['参数逐字拆开', [{ index: 0, id: 'a', type: 'function', function: { name: 'look', arguments: '' } }, ...[...args].map(c => ({ index: 0, function: { arguments: c } }))]],
    ['名称拆开', [{ index: 0, id: 'a', function: { name: 'lo' } }, { index: 0, function: { name: 'ok', arguments: args } }]],
    ['每段重复 ID 和名称', [{ index: 0, id: 'a', function: { name: 'look', arguments: args.slice(0, 5) } }, { index: 0, id: 'a', function: { name: 'look', arguments: args.slice(5) } }]],
    ['没有序号', [{ id: 'a', function: { name: 'look', arguments: args.slice(0, 5) } }, { function: { arguments: args.slice(5) } }]],
  ];
  for (const [name, parts] of calls) {
    const f = setup(stream(sse(...parts.map(part => chunk({ tool_calls: [part] })), chunk({ content: '已付款。' }, 'tool_calls'), '[DONE]')));
    assert.equal(await f.run(), '工具结果', name);
    assert.deepEqual([f.executed, f.partial], [[['look', { word }]], []], name);
  }
  const call = (index: number | undefined, id: string, fn = 'look', value = '{}') => ({ index, id, type: 'function', function: { name: fn, arguments: value } });
  for (const [name, parts] of [
    ['两个调用', [call(0, 'a'), call(1, 'b')]], ['序号相同但 ID 不同', [call(0, 'a'), call(0, 'b', 'look', '')]], ['没有序号的两个调用', [call(undefined, 'a'), call(undefined, 'b')]],
    ['未开放', [call(0, 'a', 'pay')]], ['参数没写完', [call(0, 'a', 'look', '{"word":')]], ['多余参数', [call(0, 'a', 'look', '{"confirm":true}')]],
    ['缺少 ID', [{ index: 0, function: { name: 'look', arguments: '{}' } }]],
  ] as const) {
    const f = setup(stream(sse(...parts.map(part => chunk({ tool_calls: [part] })), chunk({}, 'tool_calls'), '[DONE]')));
    await assert.rejects(f.run(), { message: badReply }, name);
    assert.deepEqual([f.executed, f.partial, f.bodies.length], [[], [], 1], name);
  }
});

test('服务忽略 stream 直接返回 JSON 时照常使用', async () => {
  const f = setup(Response.json({ choices: [{ finish_reason: 'stop', message: { content: text } }], usage: { prompt_tokens: 1 } }));
  assert.deepEqual(await f.run(), { action: 'text', text });
  assert.deepEqual([f.partial, f.steps()[0].usage], [[], { inputTokens: 1 }]);
});

test('只省略 [DONE] 或只省略结束原因都算写完，两者都没有就是断流', async () => {
  for (const body of [sse(chunk({ content: text }, 'stop')), sse(chunk({ content: text }), '[DONE]'), sse(chunk({ content: text })) + 'data: [DONE]'])
    assert.deepEqual(await setup(stream(body)).run(), { action: 'text', text });

  const whole = sse(chunk({ content: text }), chunk({}, 'stop'), '[DONE]');
  const end = new TextEncoder().encode(sse(chunk({ content: text }))).length;
  for (let cut = 0; cut <= end; cut++) {
    const f = setup(stream(new TextEncoder().encode(whole).slice(0, cut)));
    await assert.rejects(f.run(), { message: unavailable }, String(cut));
    assert.equal(f.bodies.length, 1, '不重试');
    assert.deepEqual(f.steps().map(s => s.outcome), ['unavailable', 'unavailable']);
  }
});

test('连接出错、格式错误和超长都按原有错误处理，不使用半截文字，也不重试', async () => {
  const start = sse(chunk({ content: text }));
  const broken = () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new TextEncoder().encode(start)); controller.error(new Error('test-key')); },
  }), { headers });
  const cases: [string, () => Response, string][] = [
    ['连接出错', broken, unavailable],
    ['不是 JSON', () => stream(start + 'data: {"choices"\n\n' + sse('[DONE]')), unavailable],
    ['服务报错', () => stream(start + sse({ error: { message: 'test-key' } }, '[DONE]')), unavailable],
    ['不是 UTF-8', () => stream(new Uint8Array([...new TextEncoder().encode(start), 0xff, 10, 10])), unavailable],
    ['HTTP 错误', () => new Response(start, { status: 500, headers }), unavailable],
    ['整体超长', () => stream(sse(...Array.from({ length: 50 }, () => chunk({ reasoning_content: 'x'.repeat(100_000) })), chunk({ content: text }, 'stop'), '[DONE]')), unavailable],
    ['正文超长', () => stream(sse(...Array.from({ length: 81 }, () => chunk({ content: '好'.repeat(10) })), chunk({}, 'stop'), '[DONE]')), badReply],
    ['截断', () => stream(sse(chunk({ content: text }), chunk({}, 'length'), '[DONE]')), badReply],
    ['拒答', () => stream(sse(chunk({ refusal: '不能回答' }), chunk({ content: text }, 'stop'), '[DONE]')), badReply],
    ['旧式函数调用', () => stream(sse(chunk({ function_call: { name: 'look' } }), chunk({ content: text }, 'stop'), '[DONE]')), badReply],
    ['角色不符', () => stream(sse(chunk({ role: 'user', content: text }, 'stop'), '[DONE]')), badReply],
    ['正文不是字符串', () => stream(sse(chunk({ content: [{ type: 'text', text }] }, 'stop'), '[DONE]')), badReply],
    ['没有内容', () => stream(sse(chunk({}, 'stop'), '[DONE]')), badReply],
  ];
  for (const [name, next, message] of cases) {
    const f = setup(next);
    await assert.rejects(f.run(), { message }, name);
    assert.equal(f.bodies.length, 1, name);
    assert.equal(f.steps().at(-1).outcome, message === badReply ? 'bad_reply' : 'unavailable', name);
    if (name === '正文超长') assert.ok(f.partial.every(p => p.length <= 800));
  }
});

test('写到一半的正文同样检查敏感信息、泄漏标记和密钥，不合格后不再放出', async () => {
  for (const [ok, bad] of [
    ['请联系', ' 138-0013-8000'], ['单号', '123456789012345'], ['看', '<think>先看看</think>'], ['密钥是 ', 'test-key'], ['值 ', 'token = 1'],
  ]) {
    const f = setup(stream(sse(...[...ok + bad, ...'，之后的内容。'].map(content => chunk({ content })), chunk({}, 'stop'), '[DONE]')));
    await assert.rejects(f.run(), { message: badReply });
    for (const p of f.partial) assert.ok((ok + bad).startsWith(p) && p.length < (ok + bad).length, p);
  }
  // 密钥的开头和正文相同的部分要先扣住，等后文确定不是密钥才放出。
  const f = setup(stream(sse(...['密钥是 test', '-ke', 'n。'].map(content => chunk({ content })), chunk({}, 'stop'), '[DONE]')));
  await f.run();
  assert.deepEqual(f.partial, ['密钥是 test-ken。']);
});

test('中断时取消模型请求，原样抛出中断原因，追踪记为 aborted，不与超时和故障混淆', async () => {
  const stop = new AbortController();
  const f = setup(() => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(sse(chunk({ content: text })))); stop.signal.addEventListener('abort', () => controller.error(stop.signal.reason)); },
  }), { headers }), { onPartial: () => setImmediate(() => stop.abort()) });
  await assert.rejects(f.run(stop.signal), error => error === stop.signal.reason);
  assert.deepEqual(f.steps(), [{ type: 'model', round: 1, outcome: 'aborted' }, { type: 'request', rounds: 1, outcome: 'aborted' }]);

  // 工具执行中断，以及开始前已经中断。
  const during = new AbortController();
  const g = setup(Response.json({ choices: [{ message: { tool_calls: [{ id: 'a', type: 'function', function: { name: 'look', arguments: '{}' } }] } }] }),
    { execute: async () => { during.abort(); return { reply: '迟到' }; } });
  await assert.rejects(g.run(during.signal), { name: 'AbortError' });
  assert.deepEqual(g.steps().map(s => [s.type, s.outcome]), [['model', 'ok'], ['tool', 'aborted'], ['request', 'aborted']]);
  const before = setup(Response.json({}));
  await assert.rejects(before.run(AbortSignal.abort()), { name: 'AbortError' });
  assert.deepEqual([before.bodies, before.steps()], [[], [{ type: 'request', rounds: 0, outcome: 'aborted' }]]);
});
