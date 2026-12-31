import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseTool } from './core/client.ts';
import { agentSettings, runAgent, type AgentSession, type FunctionTool, type TraceEvent } from './core/index.ts';

const settings = agentSettings({ baseUrl: 'https://example.test/v1', model: 'demo', apiKey: 'test-key' });
const messages = [{ role: 'user', content: '你好' }];
const badReply = '无效回复';
const text = '你好，我可以帮你查场地。';

const tool = (name: string): FunctionTool => ({
  type: 'function',
  function: { name, description: name, parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } },
});
const call = (name = 'look', id = 'a', args = '{}') => ({ id, type: 'function', function: { name, arguments: args } });
const say = (message: unknown, finish_reason?: unknown) => ({ choices: [{ message, finish_reason }] });

/** 依次返回给定的响应体，并记录请求、执行过的工具和收到的正文。 */
function setup(bodies: object[], extra: Partial<AgentSession<unknown>> = {}) {
  const requests: any[] = [];
  const executed: string[] = [];
  const texts: string[] = [];
  const events: TraceEvent[] = [];
  const session: AgentSession<unknown> = {
    instructions: '测试', badReply, tools: () => [tool('look')],
    async execute({ name }) {
      executed.push(name);
      return { reply: '工具结果' };
    },
    onText(content) {
      texts.push(content);
      return { action: 'text', text: content };
    },
    ...extra,
  };
  const send: typeof fetch = async (_, options) => {
    assert.equal(options?.redirect, 'error');
    requests.push(JSON.parse(String(options?.body)));
    const body = bodies.shift();
    assert.ok(body, '多余的模型请求');
    return Response.json(body);
  };
  const run = (config = settings) => runAgent(config, messages, session, { send, trace: e => { events.push(e); } });
  const steps = () => events.map(({ requestId, at, ms, ...step }) => JSON.parse(JSON.stringify(step)));
  return { requests, executed, texts, events, steps, run };
}

test('提供 onText 时首轮自动选择，兼容各种没有工具调用的写法，不执行工具', async () => {
  for (const body of [
    say({ role: 'assistant', content: text, refusal: null }, 'stop'),
    say({ content: `\n${text} ` }),
    say({ content: text, tool_calls: null }, null),
    say({ content: text, tool_calls: [], refusal: '', function_call: null }, 'stop'),
  ]) {
    const mock = setup([body]);
    assert.deepEqual(await mock.run(), { action: 'text', text });
    assert.deepEqual(mock.requests.map(r => r.tool_choice), ['auto']);
    assert.deepEqual(mock.requests[0].tools, [tool('look')]);
    assert.deepEqual(mock.texts, [text]);
    assert.deepEqual(mock.executed, []);
  }
  const longest = setup([say({ content: '好'.repeat(800) }, 'stop')]);
  assert.deepEqual(await longest.run(), { action: 'text', text: '好'.repeat(800) });
});

test('未提供 onText 时仍强制选工具，纯文本一律拒绝', async () => {
  const strict = { onText: undefined };
  for (const calls of [undefined, null, []]) {
    const mock = setup([say({ content: text, tool_calls: calls }, 'stop')], strict);
    await assert.rejects(mock.run(), { message: badReply });
    assert.equal(mock.requests[0].tool_choice, 'required');
    assert.deepEqual(mock.executed, []);
  }
  const mock = setup([say({ content: text, tool_calls: [call()] }, 'tool_calls')], strict);
  assert.equal(await mock.run(), '工具结果');
});

test('直接使用 chooseTool 的调用方仍是强制选工具，不会收到正文', async () => {
  const bodies = [say({ content: text }, 'stop'), say({ content: text, tool_calls: [call()] }, 'tool_calls')];
  const choices: string[] = [];
  const send: typeof fetch = async (_, options) => {
    choices.push(JSON.parse(String(options?.body)).tool_choice);
    return Response.json(bodies.shift());
  };
  const choose = () => chooseTool(settings, [{ role: 'user', content: '你好' }], [tool('look')],
    new AbortController().signal, send, { badReply });
  await assert.rejects(choose(), { message: badReply });
  const chosen = await choose();
  assert.equal(chosen.name, 'look');
  assert.equal(chosen.message.content, null);
  assert.deepEqual(choices, ['required', 'required']);
});

test('合法工具调用优先于附带的正文，正文不交给 onText，也不进入后续请求', async () => {
  let looked = false;
  const mock = setup([
    say({ content: text, tool_calls: [call('look', 'a')] }, 'tool_calls'),
    say({ content: text, tool_calls: [call('show', 'b')] }, 'tool_calls'),
  ], {
    tools: () => [tool(looked ? 'show' : 'look')],
    async execute({ name }) {
      if (name === 'show') return { reply: '工具结果' };
      looked = true;
      return { feedback: { count: 1 } };
    },
  });
  assert.equal(await mock.run(), '工具结果');
  assert.deepEqual(mock.requests.map(r => r.tool_choice), ['auto', 'required']);
  assert.deepEqual(mock.texts, []);
  assert.ok(!JSON.stringify(mock.requests[1]).includes(text));
});

test('首轮选过工具后，后续轮次的纯文本仍被拒绝', async () => {
  const mock = setup([say({ tool_calls: [call()] }, 'tool_calls'), say({ content: text }, 'stop')],
    { execute: async () => ({ feedback: {} }) });
  await assert.rejects(mock.run(), { message: badReply });
  assert.deepEqual(mock.requests.map(r => r.tool_choice), ['auto', 'required']);
  assert.deepEqual(mock.texts, []);
  assert.deepEqual(mock.steps().slice(2), [
    { type: 'model', round: 2, outcome: 'bad_reply', reason: 'invalid_call' }, { type: 'request', rounds: 2, outcome: 'bad_reply' },
  ]);
});

test('非法、混合或多个工具调用不会降级为正文', async () => {
  for (const calls of [
    [call('unknown')], [call('look', '')], [call('look', 'a', '{')], [call('look', 'a', '{"extra":1}')],
    [{ ...call(), type: 'other' }], [call(), call('look', 'b')], [null], {}, 'look', '', false, 0,
  ]) {
    for (const reason of ['stop', undefined, 'tool_calls']) {
      const mock = setup([say({ content: text, tool_calls: calls }, reason)]);
      await assert.rejects(mock.run(), { message: badReply }, JSON.stringify([calls, reason]));
      assert.deepEqual([mock.texts, mock.executed, mock.requests.length], [[], [], 1]);
    }
  }
});

test('截断、拒答、空白、格式不符、超长或含敏感信息的正文均拒绝，仍记录用量', async () => {
  const cases: [string, object][] = [
    ...['length', 'content_filter', 'tool_calls', 'function_call', 'unknown', 1].map((reason): [string, object] =>
      ['结束原因 ' + reason, say({ content: text }, reason)]),
    ['拒答', say({ content: text, refusal: '不能回答' }, 'stop')],
    ['旧式函数调用', say({ content: text, function_call: { name: 'look', arguments: '{}' } }, 'stop')],
    ['角色不符', say({ role: 'user', content: text }, 'stop')],
    ...[undefined, null, '', ' \n', 1, {}, [{ type: 'text', text }]].map((content): [string, object] =>
      ['正文 ' + JSON.stringify(content), say({ content }, 'stop')]),
    ['超长', say({ content: '好'.repeat(801) }, 'stop')],
    ...['手机号 138 0013-8000', '订单 123456789012345', 'sk-abcdefgh1234', 'api_key 见上', 'Bearer abc', 'token=abc', 'SCT1234567890ab']
      .map((content): [string, object] => [content, say({ content }, 'stop')]),
    ...['<tool_call>{"name":"look"}</tool_call>', '<think>先看看</think>你好', '<｜tool▁calls▁begin｜>look',
      '[TOOL_CALLS] look', '{"name":"look","arguments":{}}'].map((content): [string, object] => [content, say({ content }, 'stop')]),
    ['消息为空', say(null, 'stop')],
    ['没有候选', { choices: [] }],
    ['没有 choices', {}],
  ];
  for (const [name, body] of cases) {
    const mock = setup([{ ...body, usage: { prompt_tokens: 9, completion_tokens: 2 } }]);
    await assert.rejects(mock.run(), { message: badReply }, name);
    assert.deepEqual([mock.texts, mock.executed], [[], []], name);
    const expectedReason = name === '消息为空' ? 'invalid_call'
      : name === '没有候选' || name === '没有 choices' ? 'empty_choice' : 'invalid_text';
    assert.deepEqual(mock.steps(), [
      { type: 'model', round: 1, outcome: 'bad_reply', usage: { inputTokens: 9, outputTokens: 2 }, reason: expectedReason },
      { type: 'request', rounds: 1, outcome: 'bad_reply' },
    ], name);
  }
});

test('正文回显当前配置的密钥时拒绝，错误和追踪都不含密钥，未配置密钥时不受影响', async () => {
  const apiKey = 'mock-private-key';
  const echoed = `当前配置是 ${apiKey}。`;
  const mock = setup([say({ content: echoed }, 'stop')]);
  await assert.rejects(mock.run(agentSettings({ baseUrl: 'https://example.test/v1', model: 'demo', apiKey })), { message: badReply });
  assert.deepEqual([mock.texts, mock.executed], [[], []]);
  assert.deepEqual(mock.steps().map(step => step.outcome), ['bad_reply', 'bad_reply']);
  assert.ok(!JSON.stringify(mock.events).includes(apiKey));
  // 同一段正文只因与当前密钥相同才被拒绝。
  for (const config of [settings, agentSettings({ baseUrl: 'http://localhost:1/v1', model: 'demo' })]) {
    assert.deepEqual(await setup([say({ content: echoed }, 'stop')]).run(config), { action: 'text', text: echoed });
  }
});

test('正文答复记为成功并保留用量，追踪不含原文，也不虚构工具步骤', async () => {
  const mock = setup([{ ...say({ content: '私密正文' }, 'stop'), usage: { prompt_tokens: 12, completion_tokens: 4 } }]);
  await mock.run();
  assert.deepEqual(mock.steps(), [
    { type: 'model', round: 1, outcome: 'ok', usage: { inputTokens: 12, outputTokens: 4 } },
    { type: 'request', rounds: 1, outcome: 'ok' },
  ]);
  assert.doesNotMatch(JSON.stringify(mock.events), /私密|你好/);
});

test('onText 抛错时原样抛出，模型步骤仍为成功，请求记为 error', async () => {
  const boom = new Error('私密异常');
  const mock = setup([say({ content: text }, 'stop')], { onText() { throw boom; } });
  await assert.rejects(mock.run(), error => error === boom);
  assert.deepEqual(mock.steps(), [
    { type: 'model', round: 1, outcome: 'ok' }, { type: 'request', rounds: 1, outcome: 'error' },
  ]);
  assert.doesNotMatch(JSON.stringify(mock.events), /私密/);
});

test('期限已过时丢弃迟到的正文', async t => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const texts: string[] = [];
  const events: TraceEvent[] = [];
  await assert.rejects(runAgent(settings, messages, {
    instructions: '测试', tools: () => [tool('look')], execute: async () => ({ reply: '' }),
    onText: content => { texts.push(content); return content; },
  }, {
    send: async () => { deadline.abort(); return Response.json(say({ content: text }, 'stop')); },
    trace: e => { events.push(e); },
  }), { code: 'timeout' });
  assert.deepEqual(texts, []);
  assert.deepEqual(events.map(e => e.outcome), ['timeout', 'timeout']);
});

test('自动选择时仍为 DeepSeek 关闭思考模式，其他服务不带专有参数', async () => {
  for (const [baseUrl, thinking] of [['https://api.deepseek.com', { type: 'disabled' }], ['https://example.test/v1', undefined]] as const) {
    const mock = setup([say({ content: text }, 'stop')]);
    await mock.run(agentSettings({ baseUrl, model: 'demo', apiKey: 'test-key' }));
    assert.equal(mock.requests[0].tool_choice, 'auto');
    assert.deepEqual(mock.requests[0].thinking, thinking);
  }
});
