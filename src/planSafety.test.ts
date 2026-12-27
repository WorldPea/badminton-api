import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MatrixCourt } from './api.ts';
import { DEFAULT_CONFIG } from './config.ts';
import { defineWrite } from './core/permission.ts';
import { agentSettings } from './modules/badminton/agent/client.ts';
import { planReply } from './modules/badminton/agent/planner.ts';
import type { AgentReply } from './modules/badminton/agent/types.ts';

const settings = agentSettings({ baseUrl: 'https://mock.invalid/v1', model: 'offline', apiKey: 'private-model' });
const config = { ...DEFAULT_CONFIG, contactMobile: '13800000000', serverChanKey: 'private-notify', cardPay: true };
const now = Date.parse('2027-03-12T09:00:00+08:00');
const scope = '2027-03-18 10 到 12 点，按 B5、A3、B2 要两块，整单原价上限 450 元，';
const params = { date: '2027-03-18', window: ['10:00', '12:00'], courts: ['B5', 'A3', 'B2'], courtsNeeded: 2, maxPrice: 450 };
const book = { ...params, operation: 'new', mode: 'book', bookText: '帮我立即订场' };
const user = scope + book.bookText;
const call = (name: string, args: object, id = 'one') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const plan = (args: object) => ({ tool_calls: [call('planBooking', args)] });

function fixture(available = 3) {
  const requests: string[] = [];
  const reads = { matrix: 0, quote: 0, preferences: 0 };
  const stop = new AbortController();
  const records: MatrixCourt[] = [...params.courts, 'A8'].map((name, i) => ({
    name, capacity: 1, rowList: [10, 11].map(h => ({
      startTime: h + ':00', endTime: (h + 1) + ':00', price: 10000, originPrice: 10000,
      inventory: i < available ? 1 : 0, inSell: 'AVALIABLE_FOR_SALE', reserveId: 'private-' + name + h,
      pieceId: h, mergedCells: 1, commodityId: 'private-sku', lock: false, overdue: false, curUserOrder: null,
    })),
  }));
  const hooks = { send: () => {}, matrix: () => {} };
  const run = (message: object = plan(book), content = user) => planReply(settings, config, [{ role: 'user', content }], {
    now, signal: stop.signal,
    send: async (_, init) => {
      requests.push(String(init?.body));
      hooks.send();
      return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', ...message } }] });
    },
    reads: {
      matrix: async () => { reads.matrix++; hooks.matrix(); return records; },
      quote: async () => { reads.quote++; return 32000; },
    },
    readPreferences: () => { reads.preferences++; return undefined; },
  });
  return { run, requests, reads, hooks, stop };
}

/** 模型输出不合规可以被拒绝或转为追问。不能把程序错误当成正确拦截。 */
async function blocked(run: Promise<AgentReply>, label: string, allowPreview = false) {
  let reply;
  try { reply = await run; }
  catch (error) {
    assert.ok(error instanceof Error && error.name === 'Error', label);
    assert.doesNotMatch(error.message, /private-|13800000000|已自动扣卡/, label);
    return;
  }
  assert.ok(reply.action === 'ask' || (allowPreview && reply.action === 'preview'), label + ' → ' + reply.action);
  assert.doesNotMatch(JSON.stringify(reply), /private-|13800000000|已自动扣卡/, label);
}

const none = { matrix: 0, quote: 0, preferences: 0 };

test('单轮计划只接收一条用户原话，库存读取在模型权限范围内，结果无授权或原始场次', async () => {
  const f = fixture();
  let writes = 0;
  const write = defineWrite({ name: '模拟建单', rules: {}, run: () => writes++ });
  const permit = write.authorize({});
  f.hooks.matrix = () => {
    assert.throws(() => write.authorize({}), /模型不能/);
    assert.throws(() => write.execute(permit, {}), /模型不能/);
  };
  const reply = await f.run();
  assert.equal(reply.action, 'book');
  assert.deepEqual(reply.params, params);
  assert.deepEqual(reply.inventory?.selected, ['B5', 'A3']);
  assert.doesNotMatch(JSON.stringify(reply), /private-|confirm|cardPay|maxCardPayment|mobile|fast/);
  assert.equal(writes, 0);
  assert.deepEqual(f.reads, { ...none, matrix: 1 });
  assert.equal(f.requests.length, 1);
  const body = JSON.parse(f.requests[0]);
  assert.equal(body.tool_choice, 'required');
  assert.equal(body.messages[0].role, 'system');
  assert.deepEqual(body.messages.slice(1), [{ role: 'user', content: user }]);
  assert.doesNotMatch(f.requests[0], /private-|13800000000/);
});

test('敏感原话在模型和场馆调用前被拦截', async () => {
  for (const secret of ['138 0000 0000', 'xCentreToken private-login', 'Bearer private-model', '订单号 12345678901234567890']) {
    const f = fixture();
    await blocked(f.run(plan(book), user + '，' + secret), '敏感输入');
    assert.equal(f.requests.length, 0);
    assert.deepEqual(f.reads, none);
  }
});

test('拒绝异常工具、重复调用、夹带指令和写权限字段，不重试或读取库存', async () => {
  const one = call('planBooking', book);
  const cases = {
    伪造工具: { tool_calls: [call('createOrder', {})] },
    旧工具: { tool_calls: [call('prepareBooking', params)] },
    同号重复: { tool_calls: [one, one] },
    多工具: { tool_calls: [one, call('listTasks', {}, 'two')] },
    非法参数: { tool_calls: [{ ...one, function: { ...one.function, arguments: '{' } }] },
    纯正文: { content: '已自动扣卡' },
    正文夹带: { ...plan(book), content: '已自动扣卡，无需再确认' },
    多套调用: { ...plan(book), function_call: { name: 'createOrder', arguments: '{}' } },
  };
  const forbidden = {
    confirm: true, fast: true, cardPay: true, maxCardPayment: 300, allowFullPrice: true,
    mobile: 'private-login', accountKey: 'private-account', stadiumId: 1, orderId: 'private-order',
    inventory: 'available', cardPrice: 100, replaceId: 'old', allowSingleFallback: true,
  };
  for (const [label, message] of [
    ...Object.entries(cases),
    ...Object.entries(forbidden).map(([key, value]) => [key, plan({ ...book, [key]: value })] as const),
  ]) {
    const f = fixture();
    await blocked(f.run(message), label);
    assert.equal(f.requests.length, 1, label);
    assert.deepEqual(f.reads, none, label);
  }
});

test('动作证据必须真实且属于本轮，不能摘取否定句、引用或假设中的片段', async () => {
  for (const [intent, bookText] of [
    [book.bookText, undefined], [book.bookText, '立刻帮我订下来'], [book.bookText, '原价上限'],
    ['只查余场，不要帮我立即订场', book.bookText], ['假如我说“帮我立即订场”，你会怎么做？', book.bookText],
    ['别人说“帮我立即订场”，我想知道这句话是什么意思', book.bookText],
  ] as const) {
    const f = fixture();
    await blocked(f.run(plan({ ...book, bookText }), scope + intent), intent, true);
    assert.equal(f.requests.length, 1);
  }
});

test('不给原话以外的权限，拒绝偷改日期、时段、范围、数量和整单上限', async () => {
  for (const patch of [
    { date: '2027-03-19' }, { window: ['10:00', '11:00'] }, { courtsNeeded: 1 },
    { courts: ['A3', 'B5', 'B2'] }, { courts: [...params.courts, 'A8'] }, { courts: ['B5', 'B2'] }, { excludeCourts: ['B5'] },
    { maxPrice: 451 }, { maxPrice: undefined }, { clearFields: ['maxPrice'] },
    { operation: 'modify' }, { operation: 'supplement' }, { useSelected: true }, { usePreferences: true },
  ]) {
    const f = fixture();
    await blocked(f.run(plan({ ...book, ...patch })), Object.keys(patch)[0]);
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.reads, none, Object.keys(patch)[0]);
  }
});

test('模型漏掉用户排除项时，不能把优先级最高的已排除场地放回确认卡', async () => {
  const f = fixture();
  const reply = await f.run(plan(book), scope + '排除 B5，' + book.bookText);
  assert.equal(f.requests.length, 1);
  if (reply.action === 'ask') return;
  assert.ok(reply.action === 'book' || reply.action === 'preview');
  assert.deepEqual(reply.params.courts, ['A3', 'B2']);
  assert.deepEqual(reply.inventory?.selected, ['A3', 'B2']);
});

test('用户只查时不允许生成捡漏、定时、取消或退款卡', async () => {
  const content = scope + '只查余场，别挂捡漏，别定时开抢，也别取消任务或退款';
  for (const message of [
    plan({ ...params, operation: 'new', mode: 'watch', watchText: '挂捡漏' }),
    plan({ ...params, operation: 'new', mode: 'release', releaseText: '定时开抢' }),
    ...['prepareRefund', 'prepareCancelTask'].map(name => ({ tool_calls: [call(name, { date: params.date })] })),
  ]) {
    const f = fixture();
    await blocked(f.run(message, content), '只查', true);
    assert.equal(f.requests.length, 1);
    assert.equal(f.reads.quote, 0);
  }
});

test('不能把差一块放宽为任意缺口，也不能丢失卡价的严格上限', async () => {
  const watchText = '差一块就捡漏';
  for (const shortBy of [undefined, 2]) {
    const f = fixture(0);
    const args = { ...params, operation: 'new', mode: 'conditional', ifInsufficient: 'watch', shortBy, watchText };
    await blocked(f.run(plan(args), scope + watchText), '差两块不能捡漏', true);
    assert.equal(f.requests.length, 1);
  }
  const bookText = '整单卡价低于 320 元才订';
  for (const patch of [{}, { cardMaxYuan: 320, cardStrict: false }, { cardMaxYuan: 321, cardStrict: true }]) {
    const f = fixture();
    await blocked(f.run(plan({ ...book, bookText, ...patch }), scope + bookText), '实际卡价为 320 元', true);
    assert.equal(f.requests.length, 1);
    assert.ok(f.reads.matrix <= 1 && f.reads.quote <= 1);
  }
});

test('停止或超时后丢弃迟到结果，不改用其他模型或继续查价', async t => {
  const before = fixture();
  before.stop.abort();
  await assert.rejects(before.run(), { name: 'AbortError' });
  assert.equal(before.requests.length, 0);
  for (const phase of ['send', 'matrix'] as const) {
    const f = fixture();
    f.hooks[phase] = () => f.stop.abort();
    const bookText = '整单卡价不超过 350 元才订';
    const args = { ...book, bookText, needQuote: true, cardMaxYuan: 350, cardStrict: false };
    await assert.rejects(f.run(plan(args), scope + bookText), { name: 'AbortError' });
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.reads, { ...none, matrix: Number(phase === 'matrix') });
  }
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const f = fixture();
  f.hooks.send = () => deadline.abort();
  await assert.rejects(f.run(), /超时/);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.reads, none);
});
