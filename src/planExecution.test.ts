import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MatrixCourt } from './api.ts';
import { DEFAULT_CONFIG } from './config.ts';
import { executePlan } from './modules/badminton/agent/planExecution.ts';
import type { BookingPlan } from './modules/badminton/agent/planTypes.ts';
import type { AgentReads } from './modules/badminton/agent/types.ts';

const now = Date.parse('2026-12-27T09:00:00+08:00');
const courts = ['B7', 'B6', 'B4'];
const plan: BookingPlan = {
  operation: 'new', mode: 'conditional', date: '2026-12-29', window: ['14:00', '16:00'],
  courts, courtsNeeded: 2, maxPrice: 500, ifAvailable: 'book', ifInsufficient: 'watch', shortBy: 1,
};

function fixture(count = 2, price: number | null = 39000) {
  const records: MatrixCourt[] = courts.map((name, i) => ({
    name, capacity: 1, rowList: [14, 15].map(hour => ({
      startTime: hour + ':00', endTime: (hour + 1) + ':00', price: 12500, originPrice: 12500,
      inventory: i < count ? 1 : 0, inSell: 'AVALIABLE_FOR_SALE', reserveId: 'private-' + name + hour,
      pieceId: hour, mergedCells: 1, commodityId: 'private-sku', lock: false, overdue: false, curUserOrder: null,
    })),
  }));
  const calls: string[] = [];
  const reads: AgentReads = {
    matrix: async date => { calls.push('库存 ' + date); return records; },
    quote: async (date, cells) => { calls.push('报价 ' + date + ' ' + cells.map(c => c.court).join()); return price; },
  };
  const stop = new AbortController();
  const run = (patch: Partial<BookingPlan> = {}) => executePlan({ ...plan, ...patch }, DEFAULT_CONFIG, now, reads, stop.signal);
  return { run, records, calls, reads, stop };
}

test('执行已核对的计划只选全程同场，恰好差一块和泛指不足分别处理', async () => {
  for (const [count, shortBy, expected] of [
    [3, 1, 'book'], [2, 1, 'book'], [1, 1, 'watch'], [0, 1, 'preview'], [0, undefined, 'watch'], [0, 2, 'watch'],
  ] as const) {
    const f = fixture(count);
    f.records.reverse();
    const result = await f.run({ shortBy, bookText: '够就订', watchText: '不足捡漏' });
    assert.equal(result.action, expected);
    assert.ok('params' in result);
    assert.deepEqual(result.params.courts, courts);
    assert.equal(result.params.courtsNeeded, 2);
    assert.equal(result.params.maxPrice, 500);
    assert.equal(result.inventory?.status, count >= 2 ? 'available' : 'insufficient');
    assert.deepEqual(result.inventory?.selected, count >= 2 ? ['B7', 'B6'] : []);
    if (count >= 2) assert.equal(result.inventory?.totalPrice, 50000);
    assert.doesNotMatch(JSON.stringify(result), /private-|cardPay|confirm|fast|ifAvailable|shortBy|bookText|watchText/);
    assert.deepEqual(f.calls, ['库存 2026-12-29']);
  }
  const partial = fixture();
  partial.records[0].rowList[0].inventory = 0;
  partial.records[1].rowList[1].inventory = 0;
  assert.equal((await partial.run()).action, 'preview');
});

test('未开售、超预算和未指定分支均不会转成捡漏，只有明确开售分支可出定时卡', async () => {
  const f = fixture(1);
  f.records[1].rowList[0].inSell = 'NO_AVALIABLE_FOR_SALE';
  const unopened = await f.run();
  assert.ok(unopened.action === 'preview');
  assert.equal(unopened.inventory?.status, 'notOnSale');
  const release = await f.run({ ifNotOnSale: 'release', daysBefore: 1, at: '08:30' });
  assert.ok(release.action === 'release');
  assert.equal(release.params.at, '08:30:00');
  assert.equal(release.params.daysBefore, 1);
  const over = fixture();
  over.records[0].rowList[0].price++;
  const result = await over.run({ needQuote: true });
  assert.ok(result.action === 'preview');
  assert.equal(result.inventory?.status, 'overBudget');
  assert.equal(result.inventory.totalPrice, 50001);
  assert.equal(over.calls.length, 1);
  assert.equal((await fixture().run({ ifAvailable: undefined })).action, 'preview');
  assert.equal((await fixture(1).run({ ifInsufficient: undefined, shortBy: undefined })).action, 'preview');
});

test('卡价仅筛选本次试算，严格比较到分，未获报价不回退到原价', async () => {
  for (const [price, cardStrict, expected] of [
    [38999, true, 'book'], [39000, true, 'preview'], [39000, false, 'book'],
    [39001, false, 'preview'], [null, false, 'preview'],
  ] as const) {
    const f = fixture(3, price);
    const result = await f.run({ cardMaxYuan: 390, cardStrict });
    assert.equal(result.action, expected);
    assert.ok('params' in result);
    assert.equal(result.params.maxPrice, 500);
    assert.equal(result.inventory?.cardPrice, price);
    assert.match(result.timing, /本次试算.*未授权扣卡/);
    if (price === null) assert.match(result.timing, /无合格报价/);
    assert.doesNotMatch(JSON.stringify(result), /cardMaxYuan|maxCardPayment|cardPay|private-/);
    assert.deepEqual(f.calls, ['库存 2026-12-29', '报价 2026-12-29 B7,B7,B6,B6']);
  }
  for (const price of [null, 0, -1, 0.5, NaN, 50001]) {
    const f = fixture(2, price);
    const result = await f.run({ needQuote: true });
    assert.ok(result.action === 'preview');
    assert.equal(result.inventory?.cardPrice, null);
    assert.equal(f.calls.length, 2);
  }
});

const direct = { ifAvailable: undefined, ifInsufficient: undefined, shortBy: undefined };
test('立即预约须有可订证据，只查卡价不出卡，直接任务校验时刻且不查场', async () => {
  assert.equal((await fixture(1).run({ ...direct, mode: 'book' })).action, 'preview');
  assert.equal((await fixture(2).run({ ...direct, mode: 'book' })).action, 'book');
  const quote = await fixture().run({ ...direct, mode: 'preview', needQuote: true });
  assert.ok(quote.action === 'preview');
  assert.equal(quote.inventory?.cardPrice, 39000);
  const f = fixture();
  const release = await f.run({ ...direct, mode: 'release', date: '2026-12-30' });
  assert.ok(release.action === 'release');
  assert.equal(release.params.at, DEFAULT_CONFIG.release.time);
  const watch = await f.run({ ...direct, mode: 'watch', intervalSeconds: 15 });
  assert.ok(watch.action === 'watch');
  assert.equal(watch.params.intervalMs, 15000);
  assert.equal(watch.params.until, '2026-12-28T13:50');
  for (const patch of [
    { mode: 'release' }, { mode: 'watch', until: '2026-12-29T14:30' },
    { mode: 'watch', intervalSeconds: 2 }, { mode: 'book', date: undefined },
    { mode: 'book', maxPrice: 500.01 }, { mode: 'book', cardMaxYuan: 390.001 },
  ] as const) assert.equal((await f.run({ ...direct, ...patch })).action, 'ask');
  assert.deepEqual(f.calls, []);
});

test('未来任务不能静默放弃本次卡价要求，包括实际命中的条件分支', async () => {
  for (const patch of [
    { ...direct, mode: 'release', date: '2026-12-30' }, { ...direct, mode: 'watch' }, {},
  ] as const) {
    const f = fixture(1);
    const result = await f.run({ ...patch, cardMaxYuan: 390 });
    assert.ok(result.action === 'ask');
    assert.match(result.text, /卡价/);
    assert.ok(f.calls.length <= 1);
  }
});

test('缺格、本人订单、库存异常和报价故障均停止，错误不带场馆原文', async () => {
  for (const failure of ['partial', 'own', 'invalid', 'matrix', 'quote']) {
    const f = fixture();
    if (failure === 'partial') f.records[1].rowList.pop();
    if (failure === 'own') f.records[0].rowList[0].curUserOrder = { id: 'private-id' };
    if (failure === 'invalid') f.records[1].rowList[1].inventory = 2;
    if (failure === 'matrix' || failure === 'quote') f.reads[failure] = async () => { throw Error('private-error'); };
    await assert.rejects(f.run({ needQuote: true }), (e: Error) =>
      e.message.includes('未能确认完整场次') && !e.message.includes('private-'));
  }
});

test('中断后不再询价，不采纳已发出的查询结果', { timeout: 1500 }, async () => {
  for (const phase of ['before', 'matrix', 'quote']) {
    const f = fixture();
    const started = Promise.withResolvers<void>();
    if (phase === 'before') f.stop.abort();
    else f.reads[phase === 'matrix' ? 'matrix' : 'quote'] = () => {
      started.resolve();
      return new Promise<never>(() => {});
    };
    const result = f.run({ needQuote: true });
    if (phase !== 'before') {
      await started.promise;
      f.stop.abort();
    }
    await assert.rejects(result, error => error === f.stop.signal.reason);
    assert.equal(f.calls.length, phase === 'quote' ? 1 : 0);
  }
});
