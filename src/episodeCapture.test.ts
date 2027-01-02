import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Api, MatrixCourt } from './api.ts';
import type { AppConfig } from './config.ts';
import type { EpisodeEvent, EpisodeReason } from './episodeEvent.ts';
import { LoginExpiredError, MtopError } from './mtop.ts';
import { Scheduler, type SchedulerDeps, type TaskInput } from './scheduler.ts';
import { select } from './select.ts';

const now = Date.parse('2030-01-01T07:00:00+08:00');
const tag = { profile: 'profile-a', generation: 'g1', stadiumId: 1, propertyValueId: 2 };
const config: AppConfig = {
  stadiumId: 1, propertyValueId: 2, contactMobile: '', maxPrice: 50000, cardPay: true, pollIntervalMs: 300,
  plan: { windows: [['10:00','12:00']], courts: ['B7','B4'], courtsNeeded: 1 },
  release: { daysBefore: 2, time: '07:00:00', tzOffset: '+08:00' },
};
const slots = (free = true): MatrixCourt[] => ['B7','B4'].map(name => ({
  name, capacity: 1, rowList: [10,11].map(hour => ({
    startTime: hour + ':00', endTime: hour + 1 + ':00', price: 8000, originPrice: 8000, pieceId: hour,
    reserveId: 'private-slot-' + name + hour, commodityId: 'private-sku', mergedCells: 1,
    inventory: Number(free && name === 'B4'), inSell: 'AVALIABLE_FOR_SALE', lock: false, overdue: false, curUserOrder: null,
  })),
}));
const input: TaskInput = {
  date: '2030-01-03', plan: config.plan, mobile: 'private-contact', releaseAt: now, releaseText: 'private-release',
  confirm: true, accountKey: 'private-account', maxPrice: 50000, episode: tag, timeoutMs: 20,
};

function fixture(t: TestContext, start = now) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  t.mock.method(globalThis, 'fetch', () => assert.fail('禁止联网'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'episode-capture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tasksPath = path.join(root, 'tasks.json');
  const calls: string[] = [];
  const events: EpisodeEvent[] = [];
  const methods: Partial<Record<keyof Api, () => unknown>> = {
    myInfo: () => ({}), stadiumDetail: () => ({}), matrixPrice: () => ({ records: slots() }),
    checkSelectedPiece: () => ({ canReserve: true, orderPrice: { originPrice: 16000, discountedPrice: 16000 } }),
    conditionCheck: () => ({ isPass: true }), totalDiscountItems: () => ({}),
    optimumDiscount: () => ({ originPrice: 16000, discountedPrice: 14000, discountItems: [{ discountType: 'CARDS', code: 'private-card' }] }),
    createOrder: () => ({ order: { orderId: 'order-ref', price: 16000, payment: 0, status: 'UNPAID', companyId: 1 } }),
    startCardPay: () => ({ status: 'PAID', payment: 14000 }),
  };
  const api = new Proxy({} as Api, {
    get: (_, key: keyof Api) => async () => {
      calls.push(key);
      return (methods[key] ?? (() => assert.fail(key)))();
    },
  });
  const deps: SchedulerDeps = {
    tasksPath, notify: () => {}, recordOrder: () => {}, keepWarm: () => {}, watchSlowIntervalMs: 0,
    getApi: () => ({ api, config, accountKey: async () => input.accountKey!, episodeProfile: tag.profile }),
    recordEpisode: e => events.push(e),
    clock: { now: Date.now, rtt: 10, calibrate: async n => ({ samples: n, offset: 0, rtt: 10 }), waitUntil: async () => true },
  };
  async function advance(ms = 0) {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  }
  return { root, tasksPath, deps, api, methods, calls, events, advance };
}

test('即时建单回执仅记录真实命中和支付状态，事件副本不能污染任务或包含付款配置', async t => {
  const f = fixture(t);
  const s = new Scheduler(f.deps);
  const selected = select(slots(), config.plan)!;
  const placed = await s.bookNow({ ...input, cardPay: true, maxCardPayment: 14000 }, selected, f.api, config, false);
  assert.equal(placed.cardPay?.paid, true);
  assert.equal(f.events.length, 1);
  const [event] = f.events;
  assert.deepEqual(event, {
    tag, mode: 'immediate', at: now, date: input.date, plan: config.plan, reason: 'ordered',
    actual: { window: ['10:00','12:00'], courts: ['B4'] }, orderRef: 'order-ref', payment: 'paid',
  });
  assert.doesNotMatch(JSON.stringify(event), /private-|cardPay|confirm|fast|[Pp]rice|14000|16000|[Tt]askId|allowSingle/);
  event.plan.courts.pop();
  event.actual!.window[0] = '08:00';
  assert.equal(s.list()[0].plan.courts.length, 2);
  assert.equal(s.list()[0].bookedWindow?.[0], '10:00');
  assert.equal(f.calls.filter(x => x === 'createOrder').length, 1);
});

test('命令行同日预检只复用匹配的查单结果，观察失败不影响防重或解锁', async t => {
  const f = fixture(t);
  const s = new Scheduler(f.deps);
  await s.bookNow(input, select(slots(), config.plan)!, f.api, config, false);
  const seen: string[] = [];
  const check = () => s.checkCliBooking(f.api, input.date, input.accountKey!, order => {
    seen.push(order.status);
    throw new Error('private-observer');
  });
  f.methods.orderById = () => ({ order: { orderId:'other', status:'CLOSED' } });
  await assert.rejects(check(), /已有/);
  assert.deepEqual(seen, []);
  f.methods.orderById = () => ({ order: { orderId:'order-ref', status:'PAID' } });
  await assert.rejects(check(), /已有/);
  f.methods.orderById = () => ({ order: { orderId:'order-ref', status:'CLOSED' } });
  await check();
  assert.deepEqual(seen, ['PAID','CLOSED']);
  assert.equal(f.calls.filter(name => name === 'orderById').length, 3);
  assert.equal(f.calls.filter(name => name === 'createOrder').length, 1);
});

test('建单未知、支付未知、拒绝与取消分别处理，缺少订单号时不把命中当作成交', async t => {
  for (const scenario of ['拒绝','支付未知','建单未知','缺订单号','取消'] as const) await t.test(scenario, async ctx => {
    const f = fixture(ctx);
    if (scenario === '拒绝') f.methods.createOrder = () => { throw new MtopError('private', 'test', ['FAIL_BIZ_LIMIT::private']); };
    if (scenario === '建单未知') f.methods.createOrder = () => { throw new MtopError('private', 'test', ['FAIL_BIZ_ORDER_CREATE_RATE_LIMIT']); };
    if (scenario === '缺订单号') f.methods.createOrder = () => ({ order: {} });
    if (scenario === '支付未知') f.methods.startCardPay = () => { throw new Error('private'); };
    const s = new Scheduler(f.deps);
    const task = s.create({ ...input, mode: 'watch', until: now + 1000, cardPay: true, maxCardPayment: 14000 });
    if (scenario === '取消') s.cancel(task.id);
    await f.advance();
    assert.equal(f.events.length, 1);
    const [event] = f.events;
    assert.equal(event.mode, 'watch');
    assert.equal(event.reason, scenario === '拒绝' ? 'refused' : scenario === '支付未知' ? 'ordered' : scenario === '取消' ? 'cancelled' : 'unknown');
    assert.equal(event.payment, scenario === '支付未知' ? 'unknown' : undefined);
    assert.equal(!!event.actual, scenario === '支付未知');
    assert.equal(!!event.orderRef, scenario === '支付未知');
    assert.equal(f.calls.filter(x => x === 'createOrder').length, scenario === '取消' ? 0 : 1);
    if (event.reason === 'unknown' || event.payment === 'unknown') {
      assert.throws(() => s.remove(task.id), /未知/);
      assert.throws(() => s.create(input), /同日|已有/);
    }
  });
});

test('CLI 不把无观测、锁失败、限流、网络异常当场地售罄，旧任务不增加副作用', async t => {
  const f = fixture(t);
  const s = new Scheduler(f.deps);
  const run = () => s.bookCli(f.api, { ...config, cardPay: false }, {
    ...input, accountKey: input.accountKey!, log: () => {}, deadline: now + 100, intervalMs: 1, singleAttempt: true,
  });
  const check = async (reason: EpisodeReason) => {
    const old = f.events.length;
    await run();
    assert.equal(f.events.length, old + 1);
    const last = f.events.at(-1)!;
    assert.equal(last.reason, reason);
    assert.equal(last.actual, undefined);
    assert.equal(last.orderRef, undefined);
  };
  const unopened = slots();
  for (const court of unopened) for (const row of court.rowList) row.inSell = 'NO_AVALIABLE_FOR_SALE';
  f.methods.matrixPrice = () => ({ records: unopened });
  await check('not-on-sale');
  f.methods.matrixPrice = () => ({ records: slots(false) });
  await check('not-enough');
  f.methods.matrixPrice = () => ({ records: [] });
  await check('error');
  f.methods.matrixPrice = () => { throw new DOMException('private', 'TimeoutError'); };
  await check('network');
  f.methods.matrixPrice = () => { throw new MtopError('private', 'test', ['FAIL_SYS_LIMIT_FLOW']); };
  await check('limited');
  f.methods.matrixPrice = () => ({ records: slots() });
  for (const [code, reason] of [['FAIL_BIZ_PIECE_USER_RESERVE_LOCK_FAILED','locked'], ['FAIL_BIZ_PIECE_INVENTORY_NONE','taken']] as const) {
    f.methods.createOrder = () => { throw new MtopError('private', 'test', [code]); };
    await check(reason);
  }
  f.methods.matrixPrice = () => { throw new LoginExpiredError('test', ['FAIL_BIZ_SESSION_EXPIRED']); };
  await assert.rejects(run(), LoginExpiredError);
  assert.equal(f.events.at(-1)?.reason, 'login');
  assert.equal(f.calls.filter(name => name === 'createOrder').length, 2);
});

test('只探路可区分本人已有订单、未建单和超上限。旧任务、错馆、错项目或归属不符不入记忆', async t => {
  const f = fixture(t);
  const original = f.deps.getApi;
  const s = new Scheduler({ ...f.deps, getApi: () => f.deps.getApi() });
  const probe = async (patch: Partial<TaskInput> = {}) => {
    const task = s.create({ ...input, confirm: false, mode: 'watch', until: now + 1000, accountKey: undefined, ...patch });
    await f.advance();
    assert.notEqual(task.status, 'running');
  };
  await probe({ episode: undefined });
  await probe({ episode: { ...tag, stadiumId: 2 } });
  await probe({ episode: { ...tag, propertyValueId: 3 } });
  f.deps.getApi = () => ({ ...original(), episodeProfile: 'other' });
  await probe();
  f.deps.getApi = () => ({ api: f.api, config });
  await probe();
  assert.equal(f.events.length, 0);
  f.deps.getApi = original;
  await probe();
  await probe({ maxPrice: 15000 });
  const mine = slots();
  mine[0].rowList[0].curUserOrder = {};
  f.methods.matrixPrice = () => ({ records: mine });
  await probe();
  assert.deepEqual(f.events.map(e => e.reason), ['dry-run','over-price','already-booked']);
  assert.ok(f.events.every(e => !e.actual && !e.orderRef && !e.payment));
  assert.equal(f.calls.filter(name => name !== 'matrixPrice').length, 0);
});

test('准点成功按真实单场记录，记录回调异常或迟到不会重发建单或修改任务', async t => {
  const f = fixture(t, now - 310000);
  f.deps.recordEpisode = async event => {
    f.events.push(event);
    throw new Error('private failure');
  };
  const s = new Scheduler(f.deps);
  const task = s.create({ ...input, fast: true, timeoutMs: 120000 });
  for (const offset of [-300000,-90000,-60000,-15000,0,121000]) await f.advance(now + offset - Date.now());
  assert.equal(task.status, 'success');
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].mode, 'release');
  assert.equal(f.events[0].payment, 'unpaid');
  assert.deepEqual(f.events[0].actual?.courts, ['B4']);
  assert.equal(f.calls.filter(name => name === 'createOrder').length, 1);
  assert.doesNotMatch(JSON.stringify(s.list()), /private failure/);
});

test('重启在途任务按已建单、未决和过期区分，仅记录有归属的新任务', t => {
  const f = fixture(t);
  const base = { ...input, status: 'running', attempts: 1, createdAt: now - 1000, logs: [], deadlineAt: now - 1 };
  fs.writeFileSync(f.tasksPath, JSON.stringify([
    { ...base, id: 'a', orderId: 'order-ref', bookedWindow: ['10:00','12:00'], bookedCourt: 'B4' },
    { ...base, id: 'b', creatingAt: now - 20 },
    { ...base, id: 'c' },
    { ...base, id: 'legacy', episode: undefined, creatingAt: now - 20 },
  ]));
  new Scheduler(f.deps);
  assert.deepEqual(f.events.map(e => e.reason), ['ordered','unknown','interrupted']);
  assert.equal(f.events[0].payment, 'unknown');
  assert.deepEqual(f.events[0].actual, { courts: ['B4'], window: ['10:00','12:00'] });
  assert.deepEqual(f.calls, []);
});

test('只认实际单场，不保存单场回退或金额授权，记录同步抛错也不阻断 CLI 下单', async t => {
  const f = fixture(t);
  f.deps.recordEpisode = event => {
    f.events.push(event);
    throw new Error('private-write-failure');
  };
  const s = new Scheduler(f.deps);
  const pair = { ...config.plan, courtsNeeded: 2, zoneFirst: true, allowSingleFallback: true };
  const result = await s.bookCli(f.api, { ...config, cardPay: false }, {
    ...input, accountKey: input.accountKey!, plan: pair, log: () => {}, singleAttempt: true, deadline: now + 100, intervalMs: 1,
  });
  assert.equal(result.kind, 'ordered');
  assert.equal(f.events.length, 1);
  const [event] = f.events;
  assert.equal(event.plan.courtsNeeded, 2);
  assert.deepEqual(event.actual, { courts: ['B4'], window: ['10:00','12:00'] });
  assert.equal(event.payment, 'unpaid');
  assert.doesNotMatch(JSON.stringify(event), /allowSingleFallback|maxPrice|private-/);
  assert.equal(f.calls.filter(name => name === 'createOrder').length, 1);
});

test('正式任务执行账号变化时不归属到任一账号，也不会为观察额外查询', async t => {
  const f = fixture(t);
  let checked = 0;
  const s = new Scheduler({ ...f.deps, getApi: () => ({
    api: f.api, config, accountKey: async () => { checked++; return 'other'; },
  }) });
  const task = s.create(input);
  await f.advance();
  assert.equal(task.status, 'failed');
  assert.equal(checked, 1);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.events, []);
});

test('最后一次查场失败不能把之前的完整快照判成此次的库存情况', async t => {
  const f = fixture(t);
  let calls = 0;
  f.methods.matrixPrice = () => {
    if (++calls === 1) return { records: slots(false) };
    throw new MtopError('private', 'test', ['FAIL_SYS_LIMIT_FLOW']);
  };
  const s = new Scheduler(f.deps);
  const task = s.create({ ...input, intervalMs: 10, timeoutMs: 15 });
  await f.advance();
  await f.advance(10);
  await f.advance(5);
  assert.equal(task.status, 'failed');
  assert.equal(calls, 2);
  assert.deepEqual(f.events.map(e => e.reason), ['limited']);
});
