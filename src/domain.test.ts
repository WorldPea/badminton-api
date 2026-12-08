import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Api, MatrixCourt, MatrixRow } from './api.ts';
import type { AppConfig } from './config.ts';
import { grab, OrderRefusedError, OrderUnknownError, type GrabOptions } from './domain.ts';
import { LoginExpiredError, MtopError } from './mtop.ts';

const config: AppConfig = {
  stadiumId: 1,
  propertyValueId: 2,
  contactMobile: '',
  plan: { windows: [['10:00', '12:00']], courts: ['B7', 'B6'], courtsNeeded: 2 },
  release: { daysBefore: 2, time: '07:00:00', tzOffset: '+08:00' },
  pollIntervalMs: 300,
  maxPrice: 50000,
};

function row(court: string, startTime: string, endTime: string): MatrixRow {
  return {
    startTime,
    endTime,
    inventory: 1,
    price: 8000,
    originPrice: 8000,
    pieceId: 1,
    reserveId: `${court}-${startTime}`,
    commodityId: 'sku',
    mergedCells: 2,
    inSell: 'AVALIABLE_FOR_SALE',
    lock: false,
    overdue: false,
    curUserOrder: null,
  };
}

const records: MatrixCourt[] = ['B7', 'B6'].map((name) => ({
  name,
  capacity: 6,
  rowList: [row(name, '10:00', '11:00'), row(name, '11:00', '12:00')],
}));

/** 按脚本应答的假接口；脚本函数拿到的是第几次调用 */
type Script = Partial<Record<keyof Api, (n: number) => unknown>>;

function fakeApi(script: Script) {
  const calls: Record<string, number> = {};
  const api = new Proxy({} as Api, {
    get: (_, name: string) => name === 'then' ? undefined : async () => {
      calls[name] = (calls[name] ?? 0) + 1;
      const fn = script[name as keyof Api];
      if (!fn) throw new Error(`没预期会调用 ${name}`);
      return fn(calls[name]);
    },
  });
  return { api, calls };
}

const passChecks: Script = {
  checkSelectedPiece: () => ({ canReserve: true, message: null, orderPrice: { originPrice: 32000, discountedPrice: 32000 } }),
  conditionCheck: () => ({ isPass: true }),
  totalDiscountItems: () => ({ discountItems: [] }),
  createOrder: () => ({ order: { orderId: 'o-1', status: 'UNPAID', price: 32000, orderCancelTime: 0, subOrders: [] } }),
};

function options(overrides: Partial<GrabOptions> = {}): GrabOptions {
  return {
    date: '2026-12-10',
    plan: config.plan,
    deadline: Date.now() + 2000,
    intervalMs: 5,
    maxPrice: 50000,
    confirm: false,
    mobile: '13800138000',
    log: () => {},
    ...overrides,
  };
}

test('查询出错后继续轮询，下一次命中', async () => {
  const { api, calls } = fakeApi({
    matrixPrice: (n) => {
      if (n === 1) throw new TypeError('fetch failed');
      return { records };
    },
  });
  const result = await grab(api, config, options());
  assert.equal(result.kind, 'dry-run');
  assert.equal(calls.matrixPrice, 2);
});

test('登录态失效立刻抛出，不再轮询', async () => {
  const { api, calls } = fakeApi({
    matrixPrice: () => {
      throw new LoginExpiredError('x', ['FAIL_SYS_SESSION_EXPIRED']);
    },
  });
  await assert.rejects(grab(api, config, options()), LoginExpiredError);
  assert.equal(calls.matrixPrice, 1);
});

test('校验时场被抢走，回去重新选场再建单', async () => {
  const { api, calls } = fakeApi({
    ...passChecks,
    matrixPrice: () => ({ records }),
    checkSelectedPiece: (n) => ({
      canReserve: n > 1,
      message: n > 1 ? null : '已被预订',
      orderPrice: { originPrice: 32000, discountedPrice: 32000 },
    }),
  });
  const result = await grab(api, config, options({ confirm: true }));
  assert.equal(result.kind, 'ordered');
  assert.equal(calls.matrixPrice, 2);
  assert.equal(calls.checkSelectedPiece, 2);
  assert.equal(calls.createOrder, 1);
});

test('建单请求发出后出错，不重试', async () => {
  let beforeCreate = 0;
  const { api, calls } = fakeApi({
    ...passChecks,
    matrixPrice: () => ({ records }),
    createOrder: () => {
      throw new TypeError('The operation was aborted due to timeout');
    },
  });
  await assert.rejects(
    grab(api, config, options({ confirm: true, beforeCreate: () => beforeCreate++ })),
    OrderUnknownError,
  );
  assert.equal(calls.createOrder, 1);
  assert.equal(beforeCreate, 1);
});

test('下单前置校验不通过，直接失败不建单', async () => {
  const { api, calls } = fakeApi({
    ...passChecks,
    matrixPrice: () => ({ records }),
    conditionCheck: () => ({ isPass: false, notPassMsg: '超出限购' }),
  });
  await assert.rejects(grab(api, config, options({ confirm: true })), OrderRefusedError);
  assert.equal(calls.createOrder, undefined);
});

test('校验途中被取消，不发建单请求', async () => {
  let alive = true;
  const { api, calls } = fakeApi({
    ...passChecks,
    matrixPrice: () => ({ records }),
    conditionCheck: () => {
      alive = false;
      return { isPass: true };
    },
  });
  const result = await grab(api, config, options({ confirm: true, isAlive: () => alive }));
  assert.equal(result.kind, 'cancelled');
  assert.equal(calls.createOrder, undefined);
});

test('三项前置只读校验并发执行而非串行', async () => {
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let inFlight = 0;
  let maxInFlight = 0;
  const track = async <T>(value: T): Promise<T> => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await delay(50);
    inFlight -= 1;
    return value;
  };
  const { api, calls } = fakeApi({
    ...passChecks,
    matrixPrice: () => ({ records }),
    checkSelectedPiece: () =>
      track({ canReserve: true, message: null, orderPrice: { originPrice: 32000, discountedPrice: 32000 } }),
    conditionCheck: () => track({ isPass: true }),
    totalDiscountItems: () => track({ discountItems: [] }),
  });

  const started = Date.now();
  const result = await grab(api, config, options({ confirm: true }));
  const elapsed = Date.now() - started;

  assert.equal(result.kind, 'ordered');
  assert.equal(maxInFlight, 3);
  assert.ok(elapsed < 130, `三项校验应并发完成，实际耗时 ${elapsed}ms`);
  assert.equal(calls.totalDiscountItems, 1);
});

test('服务端原价与本地汇总不一致时，会按服务端原价复查优惠', async () => {
  const { api, calls } = fakeApi({
    ...passChecks,
    matrixPrice: () => ({ records }),
    checkSelectedPiece: () => ({
      canReserve: true,
      message: null,
      orderPrice: { originPrice: 36000, discountedPrice: 32000 },
    }),
    totalDiscountItems: (n) => ({ discountItems: n === 2 ? [{ id: 'coupon-1' }] : [] }),
  });

  await assert.rejects(grab(api, config, options({ confirm: true })), OrderRefusedError);
  assert.equal(calls.totalDiscountItems, 2);
  assert.equal(calls.createOrder, undefined);
});

test('极速模式跳过三项前置校验，直接调用建单', async () => {
  const { api, calls } = fakeApi({
    matrixPrice: () => ({ records }),
    createOrder: passChecks.createOrder,
  });

  const result = await grab(api, config, options({ confirm: true, fast: true }));
  assert.equal(result.kind, 'ordered');
  assert.equal(calls.checkSelectedPiece, undefined);
  assert.equal(calls.conditionCheck, undefined);
  assert.equal(calls.totalDiscountItems, undefined);
  assert.equal(calls.createOrder, 1);
});

test('极速模式建单明确返回场被抢走业务错，会清除建单态并重新选场', async () => {
  let slotTakenCalls = 0;
  const { api, calls } = fakeApi({
    matrixPrice: () => ({ records }),
    createOrder: (n) => {
      if (n === 1) throw new MtopError('已订', 'trade.order.create', ['FAIL_BIZ_RESERVE::该场次已被预订']);
      return passChecks.createOrder!(n);
    },
  });

  const result = await grab(
    api,
    config,
    options({ confirm: true, fast: true, onSlotTaken: () => slotTakenCalls++ }),
  );
  assert.equal(result.kind, 'ordered');
  assert.equal(calls.createOrder, 2);
  assert.equal(slotTakenCalls, 1);
});

test('极速模式建单返回限购等业务拒单时直接失败不重试', async () => {
  const { api, calls } = fakeApi({
    matrixPrice: () => ({ records }),
    createOrder: () => {
      throw new MtopError('限购', 'trade.order.create', ['FAIL_BIZ_LIMIT::超出每日限购']);
    },
  });

  await assert.rejects(grab(api, config, options({ confirm: true, fast: true })), OrderRefusedError);
  assert.equal(calls.createOrder, 1);
});

test('极速模式建单遇系统超时（FAIL_SYS）绝不重试，按 OrderUnknownError 终止', async () => {
  const { api, calls } = fakeApi({
    matrixPrice: () => ({ records }),
    createOrder: () => {
      throw new MtopError('系统超时', 'trade.order.create', ['FAIL_SYS_HSF_TIMEOUT::服务超时']);
    },
  });

  await assert.rejects(grab(api, config, options({ confirm: true, fast: true })), OrderUnknownError);
  assert.equal(calls.createOrder, 1);
});
