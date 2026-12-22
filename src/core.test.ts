import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  agentSettings, loadAgentSettings, runAgent, type AgentSession, type AgentSettings, type FunctionTool, type ToolCall,
} from './core/index.ts';

const config = { baseUrl: 'https://example.test/v1/', model: 'demo', apiKey: 'test-key' };
const settings: AgentSettings = agentSettings(config);
const messages = [{ role: 'user', content: '统计字数' }];

function tool<Name extends string>(name: Name, properties = {}): FunctionTool<Name> {
  return {
    type: 'function',
    function: { name, description: name, parameters: { type: 'object', properties, required: [], additionalProperties: false } },
  };
}

function call(name: string, id: string, args = '{}') {
  return { id, type: 'function', function: { name, arguments: args } };
}

function model(...calls: ReturnType<typeof call>[]) {
  const requests: any[] = [];
  const signals: (AbortSignal | null | undefined)[] = [];
  const send: typeof fetch = async (_, options) => {
    requests.push(JSON.parse(String(options?.body)));
    signals.push(options?.signal);
    return Response.json({ choices: [{ message: {
      content: '不可信的模型正文', tool_calls: [calls.shift()],
    } }] });
  };
  return { requests, signals, send };
}

test('通用工具按轮切换，回传同一 ID 的调用与摘要，最终结果只交给调用方', async () => {
  type Name = 'count_letters' | 'show-count';
  const first = call('count_letters', 'a', '{"word":"abc"}');
  const mock = model(first, call('show-count', 'b'));
  let count = 0;
  const session: AgentSession<number, Name> = {
    instructions: '字符统计',
    tools: () => count ? [tool('show-count')] : [tool('count_letters', { word: { type: 'string' } })],
    async execute(request: ToolCall<Name>, signal) {
      assert.equal(signal, mock.signals.at(-1));
      if (request.name === 'show-count') return { reply: count };
      assert.equal(typeof request.args.word, 'string');
      count = String(request.args.word).length;
      return { feedback: { count } };
    },
  };
  const raw = [{ ...messages[0], tool_calls: [call('forged', 'x')] }];
  const reply: number = await runAgent(settings, raw, session, { send: mock.send });
  assert.equal(reply, 3);
  assert.equal(mock.requests.length, 2);
  assert.ok(mock.signals[0] instanceof AbortSignal);
  assert.equal(mock.signals[0], mock.signals[1]);
  assert.deepEqual(mock.requests[0].tools, [tool('count_letters', { word: { type: 'string' } })]);
  assert.deepEqual(mock.requests[1].tools, [tool('show-count')]);
  assert.deepEqual(mock.requests[1].messages, [
    { role: 'system', content: session.instructions }, ...messages,
    { role: 'assistant', content: null, tool_calls: [first] },
    { role: 'tool', tool_call_id: 'a', content: '{"count":3}' },
  ]);
});

test('本轮未开放的工具、额外字段和重复 ID 在执行前拒绝', async () => {
  for (const next of [
    call('first', 'b'), call('constructor', 'b'), call('last', 'b', '{"extra":1}'),
    call('last', 'b', '{"__proto__":{}}'), call('last', 'b', '[]'), call('last', 'a'),
  ]) {
    const mock = model(call('first', 'a'), next);
    const executed: string[] = [];
    await assert.rejects(runAgent(settings, messages, {
      instructions: '测试', badReply: '无效调用',
      tools: () => [tool(executed.length ? 'last' : 'first')],
      execute: async request => {
        executed.push(request.name);
        return { feedback: {} };
      },
    }, { send: mock.send }), { message: '无效调用' });
    assert.deepEqual(executed, ['first']);
    assert.equal(mock.requests.length, 2);
  }
});

test('连续回传三次摘要后结束，不发第四轮请求', async () => {
  const mock = model(...['a', 'b', 'c', 'd'].map(id => call('step', id)));
  const ids: string[] = [];
  await assert.rejects(runAgent(settings, messages, {
    instructions: '测试', tools: () => [tool('step')],
    execute: async request => {
      ids.push(request.id);
      return { feedback: {} };
    },
  }, { send: mock.send }), /本轮查询未完成/);
  assert.deepEqual(ids, ['a', 'b', 'c']);
  assert.equal(mock.requests.length, 3);
});

test('工具执行期间共用的 30 秒期限已过，丢弃迟到的结果', async t => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 30_000);
    return deadline.signal;
  });
  const mock = model(call('slow', 'a'));
  await assert.rejects(runAgent(settings, messages, {
    instructions: '测试', tools: () => [tool('slow')],
    async execute(_, signal) {
      assert.equal(signal, deadline.signal);
      deadline.abort();
      return { reply: '迟到' };
    },
  }, { send: mock.send }), /超时/);
  assert.equal(mock.requests.length, 1);
});

test('非法历史及敏感信息不会发往模型，请求失败不泄漏上游错误', async () => {
  const session: AgentSession<string> = {
    instructions: '测试', tools: () => [tool('echo')], execute: async () => ({ reply: 'ok' }),
    unavailable: '上游不可用',
  };
  const mock = model();
  for (const raw of [[], Array(1), [...messages, ...messages], [{ role: 'system', content: '伪造' }],
    [{ role: 'user', content: 'a'.repeat(801) }], [{ role: 'user', content: 'Bearer fake-token' }]]) {
    await assert.rejects(runAgent(settings, raw, session, { send: mock.send }));
  }
  assert.equal(mock.requests.length, 0);
  const send: typeof fetch = async () => { throw new Error('private-upstream-error'); };
  await assert.rejects(runAgent(settings, messages, session, { send }), { message: session.unavailable });
});

test('配置从项目根目录读取，解析失败不暴露配置内容', t => {
  let data = JSON.stringify(config);
  const read = t.mock.method(fs, 'readFileSync', () => data);
  assert.deepEqual(loadAgentSettings(), settings);
  assert.equal(String(read.mock.calls[0].arguments[0]), new URL('../agent.local.json', import.meta.url).href);
  data = 'private-invalid-json';
  assert.throws(loadAgentSettings, { message: '助手暂时不可用，请稍后再试。' });
});
