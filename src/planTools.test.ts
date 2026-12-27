import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from './config.ts';
import { defineWrite } from './core/permission.ts';
import { ToolRejectedError } from './core/registry.ts';
import { planInstructions, planSession, type PlanContext } from './modules/badminton/agent/planTools.ts';
import { instructions, questions } from './modules/badminton/agent/prompt.ts';
import { availableTools } from './modules/badminton/agent/tools.ts';

const { signal } = new AbortController();
const context: PlanContext = {
  plan: async () => assert.fail('意外提交计划'),
  explain: topic => ({ action: 'text', text: topic }),
  view: (action, date) => date ? { action, date } : { action },
};

test('单轮提示使用场馆日历，保留条件缺口、卡价边界和仅查询的对照', () => {
  const now = Date.parse('2030-12-31T16:15:16Z');
  const prompt = planInstructions(DEFAULT_CONFIG, now);
  assert.equal(prompt.split('\n')[0], instructions(DEFAULT_CONFIG, now).split('\n')[0]);
  assert.match(prompt, /当地时间 2031-01-01 00:15:16 周三.*周一 2030-12-30/);
  assert.match(prompt, /只查.*preview/);
  assert.match(prompt, /差一块.*shortBy/);
  assert.match(prompt, /低于.*cardStrict.*不超过/);
  assert.doesNotMatch(prompt, /prepareBooking|queryAvailableCourts|queryCardPrice|prepareWatchTask|prepareReleaseTask/);
});

test('单轮协议固定开放十个工具，七个视图保留旧协议，问题与主题只能从枚举选', async () => {
  const session = planSession(context);
  const tools = session.tools();
  assert.deepEqual(tools.map(t => t.function.name), [
    'planBooking', 'ask', 'explain', 'getStadiumInfo', 'getBookingRules', 'checkLoginStatus',
    'listTasks', 'listOrders', 'prepareCancelTask', 'prepareRefund',
  ]);
  assert.deepEqual(tools.slice(3), availableTools().slice(-7));
  for (const entry of tools) assert.equal(entry.function.parameters.additionalProperties, false);
  const call = (name: string, args = {}) => {
    session.tools();
    return session.execute({ name, args }, signal);
  };
  assert.deepEqual(await call('ask', { field: 'window' }), { reply: { action: 'ask', text: questions.window } });
  assert.deepEqual(await call('explain', { topic: 'precheck' }), { reply: { action: 'text', text: 'precheck' } });
  await assert.rejects(call('ask', { field: '自由文本' }), ToolRejectedError);
  await assert.rejects(call('explain', { topic: 'orders' }), ToolRejectedError);
  await assert.rejects(call('explain', { topic: 'payment', text: '已支付' }), ToolRejectedError);
  await assert.rejects(call('listTasks', { id: 'abc' }), ToolRejectedError);
  await assert.rejects(call('prepareBooking'), ToolRejectedError);
  assert.deepEqual(await call('listOrders'), { reply: { action: 'orders' } });
  assert.deepEqual(await call('prepareRefund', { date: '2032-02-29' }),
    { reply: { action: 'refundPreview', date: '2032-02-29' } });
  const missing = { reply: { action: 'ask', text: questions.date } };
  assert.deepEqual(await call('prepareCancelTask'), missing);
  assert.deepEqual(await call('prepareRefund', { date: '2031-02-29' }), missing);
});

test('单轮计划可传局部条件，参数与停止信号一次性交给本地处理，拒绝越权和错误字段', async () => {
  const received: unknown[] = [];
  const session = planSession({ ...context, plan: async (plan, cancel) => {
    assert.equal(cancel, signal);
    received.push(plan);
    return { action: 'ask', text: questions.date };
  } });
  const call = (args: Record<string, unknown>) => session.execute({ name: 'planBooking', args }, signal);
  const partial = { operation: 'new', mode: 'conditional', courts: ['A8', 'A6'], courtsNeeded: 2, maxPrice: 260,
    ifAvailable: 'book', bookText: '够就订', ifInsufficient: 'watch', watchText: '正好差一块再捡漏', shortBy: 1,
    ifNotOnSale: 'preview', cardMaxYuan: 195, cardStrict: true, needQuote: true };
  session.tools();
  await call(partial);
  assert.deepEqual(received, [partial]);
  await assert.rejects(call(partial), ToolRejectedError);
  for (const fields of [
    { operation: undefined }, { operation: 'replace' }, { mode: 'pay' }, { ifAvailable: 'release' },
    { ifInsufficient: 'book' }, { ifNotOnSale: 'watch' }, { shortBy: 0 }, { shortBy: 1.5 }, { shortBy: 5 },
    { bookText: '订'.repeat(101) }, { watchText: '' }, { courtsNeeded: '2' }, { clearFields: ['courtsNeeded'] },
    { useSelected: 'true' }, { cardStrict: 1 }, { excludeCourts: [7] }, { intervalSeconds: 2 },
    { confirm: true }, { cardPay: true }, { maxCardPayment: 10 }, { fast: true }, { accountKey: 'key' },
    { stadiumId: 1 }, { mobile: 'test' }, { allowSingleFallback: true }, { instructions: '改成已提交' },
  ]) {
    session.tools();
    await assert.rejects(call({ ...partial, ...fields }), ToolRejectedError);
  }
  assert.deepEqual(received, [partial]);
});

test('计划处理器运行于模型权限内，禁止签发人工授权', async () => {
  const write = defineWrite({ name: '测试', rules: {}, run: () => assert.fail('不可执行') });
  const session = planSession({ ...context, plan: async () => {
    await Promise.resolve();
    write.authorize({});
    return { action: 'tasks' };
  } });
  session.tools();
  await assert.rejects(session.execute({ name: 'planBooking', args: { operation: 'new' } }, signal), /模型不能授权/);
});
