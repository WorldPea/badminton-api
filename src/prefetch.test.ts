import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApi, type MatrixCourt } from './api.ts';
import { LoginExpiredError, MtopClient, MtopError } from './mtop.ts';
import { mtopPool, type TransportRequest } from './transport.ts';
import type { RequestObservation } from './requestObservation.ts';
import type { Plan } from './select.ts';
import { orderTransport, prefetchBudget, startPrefetch, usableInventory, type PrefetchRead } from './prefetch.ts';

const plan: Plan = {
  courts: ['B7', 'B4'], windows: [['14:00', '18:00'], ['14:00', '16:00']], courtsNeeded: 1,
  choices: [
    { courts: ['B7'], window: ['14:00', '18:00'] }, { courts: ['B4'], window: ['14:00', '18:00'] },
    { courts: ['B7'], window: ['14:00', '16:00'] },
  ],
};
const rejected = { court: 'B7', window: plan.windows[0], sent: 1000 };

test('真实建单客户端只在写完建单后交出独立只读请求，不重试也不回写交易凭据', async t => {
  const auth = { xCentreToken: 'test', altySsoToken: 'test', c: 'old_123' };
  let read: PrefetchRead | undefined;
  let sent: (() => void) | undefined;
  let writes = 0;
  const result = Promise.withResolvers<void>();
  t.mock.method(mtopPool, 'request', async (_path: string, req: TransportRequest) => {
    writes++;
    sent = req.onSent;
    await result.promise;
    return { status: 200, text: JSON.stringify({ ret:['SUCCESS'], data:{order:{orderId:'test'}} }), setCookies:[] };
  });
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    reads++;
    assert.ok(new URL(url).pathname.includes('reserve.matrix.price'));
    assert.equal(init.method, 'GET');
    return Response.json({ret:['FAIL_SYS_TOKEN_EXPIRED'], c:'new_123'});
  });
  const api = createApi(new MtopClient(auth, { transport:orderTransport(auth, reader => { read = reader; }) }));
  const pending = api.createOrder({ data: {}, sign: 'test' });
  assert.equal<PrefetchRead | undefined>(read, undefined);
  assert.ok(sent);
  sent();
  assert.ok(read);
  const timeouts = t.mock.method(AbortSignal, 'timeout');
  await assert.rejects(read({ stadiumId: 1, propertyValueId: 2, date: '2099-12-20' }, new AbortController().signal), /TOKEN_EXPIRED/);
  assert.equal(timeouts.mock.calls[0].arguments[0], 1500);
  assert.equal(reads, 1);
  assert.equal(auth.c, 'old_123');
  assert.equal(writes, 1);
  result.resolve();
  assert.equal((await pending).order.orderId, 'test');
  sent = undefined;
  await api.createOrder({data: {}, sign: 'second'});
  assert.equal(typeof sent, 'function', '轮询中的每次建单写完都应能触发预取');
});

test('独立预取记录拒绝状态、主动取消、超时和网络错误，保留原异常且每次只记一条', async t => {
  const auth = { xCentreToken: 'private-token', altySsoToken: 'private-auth', c: 'private-c_1' };
  let reader: PrefetchRead | undefined;
  t.mock.method(mtopPool, 'request', async (_path: string, req: TransportRequest) => {
    req.onSent?.();
    return { status: 200, text: JSON.stringify({ ret: ['SUCCESS'], data: {} }), setCookies: [] };
  });
  const api = createApi(new MtopClient(auth, { transport: orderTransport(auth, read => { reader = read; }) }));
  await api.createOrder({ data: {}, sign: 'private-sign' });
  assert.ok(reader);
  const params = { stadiumId: 1, propertyValueId: 2, date: '2099-12-20' };
  const events: RequestObservation[] = [];
  const log = (e: RequestObservation) => { events.push(e); throw Error('private-observer'); };
  let reply: (signal: AbortSignal) => Response;
  const fetches = t.mock.method(globalThis, 'fetch', async (_url: string, opts: { signal: AbortSignal }) => reply(opts.signal));
  for (const status of [401, 403, 429]) {
    reply = () => new Response('private-denial', { status });
    await assert.rejects(reader(params, new AbortController().signal, log), new RegExp('HTTP ' + status));
  }
  for (const name of ['AbortError', 'TimeoutError']) {
    const controller = new AbortController();
    const original = new DOMException('private-reason', name);
    reply = signal => { controller.abort(original); throw signal.reason; };
    await assert.rejects(reader(params, controller.signal, log), e => e === original);
  }
  const network = new TypeError('private-network');
  reply = () => { throw network; };
  await assert.rejects(reader(params, new AbortController().signal, log), e => e === network);
  reply = () => new Response(new ReadableStream({ start(c) { c.error(network); } }), {status: 502});
  await assert.rejects(reader(params, new AbortController().signal, log), e => e === network);
  const interrupted = new DOMException('private-body', 'AbortError');
  for (const reason of ['TimeoutError', 'AbortError', 'no-signal']) {
    const controller = new AbortController();
    reply = () => new Response(new ReadableStream({ start(c) {
      if (reason !== 'no-signal') controller.abort(new DOMException('private-cause', reason));
      c.error(interrupted);
    } }), { status: 200 });
    await assert.rejects(reader(params, controller.signal, log), e => e === interrupted);
  }
  reply = () => Response.json({ret:['FAIL_SYS_TRAFFIC_LIMIT::private-description']});
  await assert.rejects(reader(params, new AbortController().signal, log), MtopError);
  reply = () => Response.json({ret:['SUCCESS'], data:{records:[]}});
  assert.deepEqual((await reader(params, new AbortController().signal, log)).records, []);
  assert.equal(fetches.mock.callCount(), 12);
  assert.deepEqual(events.map(e => [e.status, e.code]), [
    [401, 'HTTP_UNAUTHORIZED'], [403, 'HTTP_FORBIDDEN'], [429, 'HTTP_RATE_LIMITED'],
    [undefined, 'CLIENT_CANCELLED'], [undefined, 'TIMEOUT'], [undefined, 'NETWORK_ERROR'],
    [502, 'NETWORK_ERROR'], [200, 'TIMEOUT'], [200, 'CLIENT_CANCELLED'], [200, 'NETWORK_ERROR'],
    [200, 'FAIL_SYS_TRAFFIC_LIMIT'], [200, 'SUCCESS'],
  ]);
  assert.doesNotMatch(JSON.stringify(events), /private-|signal|headers|reason/i);
});

const matrix = (): MatrixCourt[] => plan.courts.map(name => ({
  name, capacity: 6, rowList: [14, 15, 16, 17].map(h => ({
    startTime: h + ':00', endTime: (h + 1) + ':00', price: 12500, originPrice: 12500, pieceId: h,
    reserveId: name + h, commodityId: 'sku', mergedCells: 1, inventory: Number(name !== 'B7' || h < 16),
    inSell: 'AVALIABLE_FOR_SALE', lock: false, overdue: false, curUserOrder: null,
  })),
}));

test('预取只用发出至今足够新、完整开售且与拒单不冲突的库存，保留同场短时段', () => {
  const valid = (records: MatrixCourt[], now = 1500) =>
    usableInventory({ records, sent: 1000, received: 1200 }, now, plan, rejected, 50000);
  const rows = matrix();
  assert.equal(valid(rows), true);
  assert.equal(usableInventory({ records: rows, sent: 999, received: 1050 }, 1100, plan, rejected, 50000), false);
  assert.equal(valid(rows, 2100), false);
  assert.equal(valid(rows, 999), false);
  assert.equal(valid(rows.slice(1)), false);
  assert.equal(valid([...rows, rows[1]]), false);
  assert.equal(valid([...rows, null as unknown as MatrixCourt]), false);
  assert.equal(valid([...rows, { ...rows[0], name:'A1', rowList: [null as any] }]), false);
  for (const change of [
    { inSell: 'NO_AVALIABLE_FOR_SALE' }, { inventory: 2 }, { reserveId: '' }, { price: 0 },
  ]) {
    const partial = matrix();
    Object.assign(partial[0].rowList[2], change);
    assert.equal(valid(partial), false);
  }
  const gap = matrix();
  gap[0].rowList.pop();
  assert.equal(valid(gap), false);
  const conflict = matrix();
  for (const row of conflict[0].rowList) row.inventory = 1;
  assert.equal(valid(conflict), false);
  for (const row of rows[1].rowList) row.inventory = 0;
  assert.equal(valid(rows), true);
  for (const row of rows[0].rowList) row.inventory = 0;
  assert.equal(valid(rows), false);
});

test('单场和优先双场预取必须覆盖全部目标，且按原顺位选出的下一单不能与拒单相同', () => {
  const single: Plan = { courts: ['B7','B4'], windows: [['14:00','16:00'],['16:00','18:00']], courtsNeeded: 1 };
  const pair = { ...single, courtsNeeded: 2, zoneFirst: true, allowSingleFallback: true };
  const valid = (plan: Plan, records: MatrixCourt[], court: string) =>
    usableInventory({ records, sent: 1000, received: 1200 }, 1300, plan,
      { court, window: ['14:00','16:00'], sent: 900 }, 50000);
  const rows = matrix();
  for (const [task, first] of [[single, 'B7'], [pair, 'B7/B4']] as const) {
    assert.equal(valid(task, rows, first), false);
    assert.equal(valid(task, rows, 'A7'), true);
    assert.equal(valid(task, rows.slice(1), 'A7'), false);
    const partial = matrix();
    partial[1].rowList.pop();
    assert.equal(valid(task, partial, 'A7'), false);
    const mixed = matrix();
    mixed[0].rowList[3].inSell = 'NO_AVALIABLE_FOR_SALE';
    assert.equal(valid(task, mixed, 'A7'), false);
  }
  assert.equal(valid({ ...single, courtsNeeded: 2 }, rows, 'A7/A6'), false);
});

test('动态有效期保留发出后首秒，之后要求收到不超过 600 毫秒，绝不超过 1800 毫秒', () => {
  const valid = (latency: number, age: number) => usableInventory({
    records: matrix(), sent: 1000, received: 1000 + latency,
  }, 1000 + age, plan, rejected, 50000);
  assert.equal(valid(150, 1000), true);
  assert.equal(valid(150, 1001), false);
  assert.equal(valid(600, 1200), true);
  assert.equal(valid(600, 1201), false);
  assert.equal(valid(1200, 1800), true);
  assert.equal(valid(1400, 1801), false);
  assert.equal(valid(1500, 1799), true);
  assert.equal(valid(1501, 1600), false);
  assert.equal(valid(-1, 300), false);
  assert.equal(valid(400, 399), false);
  assert.equal(valid(NaN, 500), false);
});

test('预取慢响应记录实际收到时刻，超出 1500 毫秒或 15 秒窗口的回包不能使用', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const deadlines: number[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    deadlines.push(ms);
    return new AbortController().signal;
  });
  for (const [ageAtStart, latency] of [[0, 1400], [0, 1501], [14600, 301]]) {
    const start = Date.now();
    const pending = Promise.withResolvers<MatrixCourt[]>();
    const stop = startPrefetch(start - ageAtStart, Date.now, () => true, () => pending.promise);
    t.mock.timers.tick(100);
    t.mock.timers.tick(latency);
    pending.resolve(matrix());
    await pending.promise;
    if (latency === 1400) assert.deepEqual(stop(), {sent:start+100, received:start+1500, records:matrix()});
    else assert.equal(stop(), undefined);
  }
  assert.deepEqual(deadlines, [1500, 1500, 300]);
});

test('开售前不预取，每次只有一轮在途，准点阶段结束立即中止晚到的请求', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const pending = Promise.withResolvers<MatrixCourt[]>();
  const signals: AbortSignal[] = [];
  const stop = startPrefetch(1200, Date.now, () => true, signal => {
    signals.push(signal);
    return pending.promise;
  });
  t.mock.timers.tick(200);
  assert.equal(signals.length, 0);
  t.mock.timers.tick(2400);
  assert.equal(signals.length, 1);
  assert.equal(stop(), undefined);
  assert.ok(signals[0].aborted);
  pending.resolve(matrix());
  await pending.promise;
  t.mock.timers.tick(5000);
  assert.equal(signals.length, 1);
});

test('连续等待时每 600 毫秒最多预取一次，十五秒内最多 25 次，其他错误不重试', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const times: number[] = [];
  const stop = startPrefetch(1000, Date.now, () => true, async () => {
    times.push(Date.now());
    return matrix();
  });
  for (let i = 0; i < 320; i++) { t.mock.timers.tick(50); await Promise.resolve(); }
  assert.deepEqual(times, Array.from({ length: 25 }, (_, i) => 1100 + i * 600));
  assert.equal(stop()?.sent, 15500);
  let attempts = 0;
  const failed = startPrefetch(Date.now(), Date.now, () => true, async () => { attempts++; throw new Error('busy'); });
  t.mock.timers.tick(200);
  await Promise.resolve();
  t.mock.timers.tick(3000);
  assert.equal(attempts, 1);
  assert.equal(failed(), undefined);
});

test('连续预取超时只扣当轮次数，满 1500 毫秒后不再额外等 600 毫秒，下一轮正常取新库存', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const budget = prefetchBudget();
  const times: number[] = [];
  const first = Promise.withResolvers<MatrixCourt[]>();
  const stop = startPrefetch(1000, Date.now, () => true, async () => {
    times.push(Date.now());
    if (times.length === 1) return first.promise;
    if (times.length === 2) throw new MtopError('mock', 'reserve.matrix.price', ['FAIL_SYS_SERVICE_TIMEOUT::超时']);
    return matrix();
  }, budget);
  t.mock.timers.tick(100);
  t.mock.timers.tick(1500);
  assert.deepEqual(times, [1100]);
  first.reject(new DOMException('mock', 'TimeoutError'));
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual(times, [1100, 2601]);
  t.mock.timers.tick(599);
  assert.equal(times.length, 2);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual(stop(), { sent: 3201, received: 3201, records: matrix() });
  assert.equal(budget.remaining, 22);
  t.mock.timers.tick(2000);
  assert.equal(times.length, 3);
});

test('超时后迟到的库存不采用，继续下一轮；建单返回后的主动取消不重启', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  const late = Promise.withResolvers<MatrixCourt[]>();
  const next = Promise.withResolvers<MatrixCourt[]>();
  const budget = prefetchBudget();
  let calls = 0;
  const stop = startPrefetch(1000, Date.now, () => true, () => ++calls === 1 ? late.promise : next.promise, budget);
  t.mock.timers.tick(100);
  t.mock.timers.tick(1500);
  timeout.abort(new DOMException('mock', 'TimeoutError'));
  late.resolve(matrix());
  await late.promise;
  t.mock.timers.tick(1);
  assert.equal(calls, 2);
  assert.equal(stop(), undefined);
  next.reject(new DOMException('mock', 'TimeoutError'));
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(3000);
  assert.equal(calls, 2);
  assert.equal(budget.remaining, 23);
});

test('限流、登录过期、混合错误和普通网络错误仍停用预取', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  for (const error of [
    new MtopError('mock', 'reserve.matrix.price', ['FAIL_SYS_TRAFFIC_LIMIT::timeout']),
    new LoginExpiredError('reserve.matrix.price', ['FAIL_SYS_SESSION_EXPIRED']),
    new MtopError('mock', 'reserve.matrix.price', ['FAIL_SYS_TIMEOUT', 'FAIL_SYS_TRAFFIC_LIMIT']),
    new Error('timeout'), new DOMException('mock', 'AbortError'),
  ]) {
    const budget = prefetchBudget();
    let calls = 0;
    const stop = startPrefetch(Date.now(), Date.now, () => true, async () => { calls++; throw error; }, budget);
    t.mock.timers.tick(100);
    await Promise.resolve();
    t.mock.timers.tick(1500);
    assert.equal(stop(), undefined);
    assert.equal(calls, 1);
    assert.equal(budget.remaining, 0);
  }
});

test('持续超时仍遵守 25 次总额度和 15 秒的截止时间', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  for (const startAt of [1000, 15300]) {
    const budget = prefetchBudget();
    const times: number[] = [];
    const releaseAt = Date.now() - (startAt - 1000);
    const stop = startPrefetch(releaseAt, Date.now, () => true, async () => {
      times.push(Date.now());
      throw new DOMException('mock', 'TimeoutError');
    }, budget);
    for (let i = 0; i < 160; i++) { t.mock.timers.tick(100); await Promise.resolve(); }
    assert.equal(times.length, startAt === 1000 ? 25 : 1);
    assert.equal(budget.remaining, 25 - times.length);
    assert.equal(stop(), undefined);
  }
});

test('首轮构造请求的同步耗时不能挤占两次实际发出之间的 600 毫秒', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  let setupMs = 0;
  const now = () => Date.now() + setupMs;
  const times: number[] = [];
  const stop = startPrefetch(1000, now, () => true, async () => {
    if (!times.length) setupMs += 3;
    times.push(now());
    return matrix();
  });
  t.mock.timers.tick(100);
  await Promise.resolve();
  t.mock.timers.tick(599);
  assert.deepEqual(times, [1103]);
  t.mock.timers.tick(1);
  assert.deepEqual(times, [1103, 1703]);
  stop();
});

test('查询超过 600 毫秒时等它返回再发下一轮，不并发也不补发积压的请求', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const pending = Promise.withResolvers<MatrixCourt[]>();
  const times: number[] = [];
  const stop = startPrefetch(1000, Date.now, () => true, () => {
    times.push(Date.now());
    return pending.promise;
  });
  t.mock.timers.tick(100);
  t.mock.timers.tick(720);
  assert.deepEqual(times, [1100]);
  pending.resolve(matrix());
  await pending.promise;
  t.mock.timers.tick(1);
  await Promise.resolve();
  t.mock.timers.tick(599);
  assert.deepEqual(times, [1100, 1821]);
  stop();
});

test('多次建单共用 25 次预取额度，取消照计，旧响应不覆盖新快照', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const budget = prefetchBudget();
  const times: number[] = [];
  const pending = Promise.withResolvers<MatrixCourt[]>();
  const start = () => startPrefetch(1000, Date.now, () => true, async () => {
    times.push(Date.now());
    return times.length === 1 ? pending.promise : matrix();
  }, budget);
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const first = start();
  await advance(100);
  assert.equal(first(), undefined);
  const second = start();
  await advance(599);
  assert.deepEqual(times, [1100]);
  await advance(1);
  pending.resolve([]);
  await advance(0);
  assert.deepEqual(second()?.records, matrix());
  for (let i = 0; i < 23; i++) {
    const stop = start();
    await advance(600);
    assert.ok(stop());
  }
  assert.equal(budget.remaining, 0);
  const last = start();
  await advance(600);
  assert.equal(last(), undefined);
  assert.deepEqual(times, Array.from({ length: 25 }, (_, i) => 1100 + i * 600));
});

test('轮询延续预取时不重置截止时间，真实错误后不再预取', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const budget = prefetchBudget();
  let calls = 0;
  const start = (b: typeof budget) => startPrefetch(1000, Date.now, () => true, async () => {
    calls++;
    throw Error('busy');
  }, b);
  const first = start(budget);
  t.mock.timers.tick(150);
  await Promise.resolve();
  first();
  const next = start(budget);
  t.mock.timers.tick(2000);
  await Promise.resolve();
  next();
  assert.equal(calls, 1);
  t.mock.timers.tick(12800);
  const late = start(prefetchBudget());
  t.mock.timers.tick(200);
  late();
  assert.equal(calls, 1);
});
