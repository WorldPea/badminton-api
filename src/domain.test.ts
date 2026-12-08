import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Api, MatrixCourt, MatrixRow } from './api.ts';
import type { AppConfig } from './config.ts';
import { grab, OrderRefusedError, OrderUnknownError, type GrabOptions } from './domain.ts';
import { LoginExpiredError } from './mtop.ts';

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
