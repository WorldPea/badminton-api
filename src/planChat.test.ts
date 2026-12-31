import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentSettings } from './modules/badminton/agent/client.ts';
import { conversationPrompt, followUpPrompt, localAnswer } from './modules/badminton/agent/conversation.ts';
import { explainPlan } from './modules/badminton/agent/planChat.ts';

const settings = agentSettings({ baseUrl: 'https://model.invalid/v1', apiKey: 'private-model', model: 'scripted' });
const deadline = new AbortController().signal;
const question = '为什么要提前 5 分钟预检？';
const explanation = '预检会先核对登录态。发现失效时可以提前处理。';
const answer = (content: string) => Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] });
const stream = (...parts: string[]) => new Response(
  [...parts, null].map(content => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content },
    finish_reason: content === null ? 'stop' : null }] }) + '\n\n').join('') + 'data: [DONE]\n\n',
  { headers: { 'Content-Type': 'text/event-stream' } },
);

test('能力清单直接取本地说明，其他解释只发送同主题问答与用户原话', async t => {
  const bodies: any[] = [];
  const send: typeof fetch = async (_, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return answer(explanation);
  };
  t.mock.method(AbortSignal, 'timeout', () => assert.fail('解释请求不得重置首轮截止时间'));
  const capabilities = await explainPlan(settings, '你能做什么', 'capability', undefined, { send, deadline });
  assert.deepEqual(capabilities.reply, { action: 'text', text: localAnswer('capability') });
  const greeting = await explainPlan(settings, '你好', 'greeting', undefined, { send, deadline });
  assert.deepEqual(greeting.reply, { action: 'text', text: localAnswer('greeting') });
  const thanks = await explainPlan(settings, '谢谢', 'thanks', undefined, { send, deadline });
  assert.deepEqual(thanks.reply, { action: 'text', text: localAnswer('thanks') });
  assert.equal(bodies.length, 0);
  const first = await explainPlan(settings, question, 'precheck', capabilities.chat, { send, deadline });
  const next = await explainPlan(settings, '再说详细点', 'general', first.chat, { send, deadline });
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[0].messages, [{ role: 'system', content: conversationPrompt }, { role: 'user', content: question }]);
  assert.deepEqual(bodies[1].messages, [{ role: 'system', content: conversationPrompt + '\n' + followUpPrompt },
    { role: 'user', content: question }, { role: 'assistant', content: explanation }, { role: 'user', content: '再说详细点' }]);
  for (const body of bodies) {
    assert.equal(body.tool_choice, 'auto');
    assert.deepEqual(body.tools.map((tool: any) => tool.function.name), ['getCapabilities']);
    assert.doesNotMatch(JSON.stringify(body), /private-model|planBooking|prepareBooking/);
  }
  assert.equal(first.chat.messages.length, 2);
  assert.equal(next.chat.messages.length, 4);
  assert.equal(next.chat.topic, 'precheck');
});

test('只逐句展示通过检查的文字，历史保留最终安全答复', async () => {
  const parts: string[] = [];
  const result = await explainPlan(settings, question, 'precheck', undefined, {
    deadline, onDelta: part => parts.push(part), send: async () => stream('预检会先核对', '登录态。', '已帮你', '付款。'),
  });
  assert.deepEqual(parts, ['预检会先核对登录态。']);
  assert.deepEqual(result.reply, { action: 'text', text: localAnswer('precheck') });
  assert.equal(result.chat.messages.at(-1)?.content, result.reply.text);
  assert.doesNotMatch(JSON.stringify(result), /已帮你付款/);
});

test('能力清单后的追问沿用能力主题，可以补充解释', async () => {
  let { chat } = await explainPlan(settings, '能做什么', 'capability', undefined, { deadline });
  for (let i = 0; i < 4; i++) ({ chat } = await explainPlan(settings, '能做什么', 'capability', chat, { deadline }));
  const answerText = '比如可以先试算余场，再决定是否准备订场方案。';
  const sent: unknown[] = [];
  const next = await explainPlan(settings, '举个例子', 'general', chat, {
    deadline, send: async (_, init) => {
      sent.push(JSON.parse(String(init?.body)).messages.slice(1));
      return answer(answerText);
    },
  });
  assert.equal(chat.messages.length, 10);
  assert.deepEqual(sent, [[...chat.messages, { role: 'user', content: '举个例子' }]]);
  assert.equal(next.chat.topic, 'capability');
  assert.equal(next.reply.text, answerText);
});

test('问答历史只保留最近五轮，不得用任意工具或不可信正文改写问答', async () => {
  const send = async () => answer(explanation);
  let { chat } = await explainPlan(settings, question, 'precheck', undefined, { deadline, send });
  for (let i = 0; i < 5; i++) ({ chat } = await explainPlan(settings, '再详细一点', 'precheck', chat, { deadline, send }));
  assert.equal(chat.messages.length, 10);
  assert.equal(chat.messages[0].content, '再详细一点');
  const previous = structuredClone(chat);
  await assert.rejects(explainPlan(settings, '举个例子', 'precheck', chat, {
    deadline,
    send: async () => Response.json({ choices: [{ finish_reason: 'tool_calls', message: { content: explanation, tool_calls: [
      { id: 'bad', type: 'function', function: { name: 'planBooking', arguments: '{}' } },
    ] } }] }),
  }), /未能识别/);
  assert.deepEqual(chat, previous);
});

test('超时和用户停止后不再请求，也不接收后续句子或最终答复', async () => {
  for (const timeout of [false, true]) {
    const timer = new AbortController();
    const user = new AbortController();
    const abort = () => (timeout ? timer : user).abort();
    const parts: string[] = [];
    let calls = 0;
    let seen: AbortSignal | null | undefined;
    const run = () => explainPlan(settings, question, 'precheck', undefined, {
      deadline: timer.signal, signal: user.signal,
      onDelta: part => { parts.push(part); abort(); },
      send: async (_, init) => {
        calls++;
        seen = init?.signal;
        return stream('预检会先核对登录态。', '发现失效时可以提前处理。');
      },
    });
    const stopped = (error: unknown) => error instanceof Error &&
      (timeout ? /超时/.test(error.message) : error === user.signal.reason);
    await assert.rejects(run(), stopped);
    assert.ok(seen?.aborted, '被停止的请求应收到同一个停止事件');
    await assert.rejects(run(), stopped);
    assert.equal(calls, 1);
    assert.deepEqual(parts, ['预检会先核对登录态。']);
  }
});
