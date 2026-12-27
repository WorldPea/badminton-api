import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Api, MatrixCourt, MatrixRow } from './api.ts';
import type { AppConfig } from './config.ts';
import {
  createMatrixFetcher,
  grab,
  limitsForSelection,
  OrderRefusedError,
  OrderUnknownError,
  pagePlan,
  orderNotice,
  paymentNote,
  placeOrder,
  watchHotFrom,
  type GrabOptions,
} from './domain.ts';
import { LoginExpiredError, MtopError } from './mtop.ts';
import { epochOf } from './util.ts';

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

for (const fast of [false, true]) {
  for (const code of ['FAIL_BIZ_PIECE_INVENTORY_NONE', 'FAIL_BIZ_PIECE_USER_RESERVE_LOCK_FAILED::系统繁忙，请稍后再试']) {
    test(`${fast ? '极速' : '普通'}轮询遇到 ${code} 重新查询后才换场`, async () => {
      const { api, calls } = fakeApi({
        ...passChecks,
        matrixPrice: () => ({ records }),
        createOrder: (n) => {
          if (n === 1) throw new MtopError('拒单', 'trade.order.create', [code]);
          return passChecks.createOrder!(n);
        },
      });
      let releases = 0;
      const result = await grab(api, config, options({ confirm: true, fast, onSlotTaken: () => releases++ }));
      assert.equal(result.kind, 'ordered');
      assert.equal(calls.matrixPrice, 2);
      assert.equal(calls.createOrder, 2);
      assert.equal(releases, 1);
    });
  }
}

test('建单后库存文案、歧义错误和成功冷却不能触发重放', async () => {
  for (const ret of [
    ['FAIL_BIZ_OTHER::库存服务异常'],
    ['FAIL_BIZ_PIECE_INVENTORY_NONE', 'FAIL_SYS_SERVICE_TIMEOUT'],
    ['FAIL_BIZ_ORDER_CREATE_RATE_LIMIT::下单频繁'],
  ]) {
    const { api, calls } = fakeApi({
      matrixPrice: () => ({ records }),
      createOrder: (n) => {
        if (n === 1) throw new MtopError('异常', 'trade.order.create', ret);
        return passChecks.createOrder!(n);
      },
    });
    await assert.rejects(grab(api, config, options({ confirm: true, fast: true })), OrderUnknownError);
    assert.equal(calls.createOrder, 1);
  }
});

// ---------- 矩阵分页 ----------

/** 能读到请求参数的矩阵 fake api（分页测试用） */
function fakeMatrixApi(handler: (params: Record<string, unknown>, n: number) => unknown) {
  const calls: Record<string, unknown>[] = [];
  const api = new Proxy({} as Api, {
    get(_t, name: string) {
      return async (params: Record<string, unknown>) => {
        calls.push({ method: name, ...params });
        return handler(params, calls.length);
      };
    },
  });
  return { api, calls };
}

/** 真实顺序：A1…A10,B1…B7,V1…V3，共 20 块 */
const COURT_NAMES = [
  ...Array.from({ length: 10 }, (_, i) => `A${i + 1}`),
  ...Array.from({ length: 7 }, (_, i) => `B${i + 1}`),
  'V1',
  'V2',
  'V3',
];
const fullRecords = COURT_NAMES.map((name) => ({
  name,
  capacity: 8,
  rowList: [row(name, '10:00', '11:00'), row(name, '11:00', '12:00')],
}));

/** 分页方案是否覆盖全部目标序号 */
function covered(plan: { pageNo: number; pageSize: number }[], positions: number[]): boolean {
  return positions.every((p) =>
    plan.some(({ pageNo, pageSize }) => p >= pageNo * pageSize && p < (pageNo + 1) * pageSize),
  );
}

test('pagePlan：默认优先级 6 块场拆 2 段，2 个请求覆盖全部', () => {
  const plan = pagePlan([16, 15, 14, 6, 5, 4]);
  assert.equal(plan.length, 2);
  assert.ok(covered(plan, [4, 5, 6, 14, 15, 16]));
  assert.deepEqual(plan, [
    { pageNo: 1, pageSize: 4 },
    { pageNo: 2, pageSize: 6 },
  ]);
});

test('pagePlan：单连续段只需 1 个请求', () => {
  const plan = pagePlan([10, 11, 12]);
  assert.equal(plan.length, 1);
  assert.ok(covered(plan, [10, 11, 12]));
});

test('pagePlan：3 段合并间隔最小的相邻两段成 2 段', () => {
  // 段 [0,1] [5] [10,11]：间隔 3 和 4，合并前两段 → [0..5] [10..11]
  const plan = pagePlan([0, 1, 5, 10, 11]);
  assert.equal(plan.length, 2);
  assert.ok(covered(plan, [0, 1, 5, 10, 11]));
  assert.deepEqual(plan, [
    { pageNo: 0, pageSize: 6 },
    { pageNo: 5, pageSize: 2 },
  ]);
});

test('pagePlan：单块场用 pageSize=1 只取那一块；空输入返回空', () => {
  assert.deepEqual(pagePlan([16]), [{ pageNo: 16, pageSize: 1 }]);
  assert.deepEqual(pagePlan([]), []);
});

test('createMatrixFetcher：首轮整页建索引，之后只取覆盖目标场地的分页', async () => {
  const { api, calls } = fakeMatrixApi((params) => {
    const pageNo = Number(params.pageNo ?? 0);
    const pageSize = Number(params.pageSize ?? 200);
    return { records: fullRecords.slice(pageNo * pageSize, pageNo * pageSize + pageSize) };
  });
  const fetchRecords = createMatrixFetcher(api, config, '2026-12-10', ['B7', 'B6', 'B5', 'A7', 'A6', 'A5']);

  const first = await fetchRecords();
  assert.equal(first.length, 20);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pageSize ?? 200, 200);

  const second = await fetchRecords();
  assert.equal(calls.length, 3); // 2 段并发
  assert.deepEqual(
    calls.slice(1).map((c) => ({ pageNo: c.pageNo, pageSize: c.pageSize })),
    pagePlan([4, 5, 6, 14, 15, 16]),
  );
  const names = second.map((c) => c.name);
  for (const target of ['B7', 'B6', 'B5', 'A7', 'A6', 'A5']) assert.ok(names.includes(target));
  assert.ok(second.length < 20);
});

test('createMatrixFetcher：分页缺目标场地时本轮退回整页并重建索引', async () => {
  const logs: string[] = [];
  const { api, calls } = fakeMatrixApi((params) => {
    const pageNo = Number(params.pageNo ?? 0);
    const pageSize = Number(params.pageSize ?? 200);
    let slice = fullRecords.slice(pageNo * pageSize, pageNo * pageSize + pageSize);
    if (pageSize < 200) slice = slice.filter((c) => c.name !== 'B6'); // 模拟分页丢场
    return { records: slice };
  });
  const fetchRecords = createMatrixFetcher(api, config, '2026-12-10', ['B7', 'B6'], (t) => logs.push(t));

  await fetchRecords(); // 首轮整页
  const second = await fetchRecords();
  assert.equal(second.length, 20); // 退回整页
  assert.equal(calls.length, 3); // 1 整页 + 1 分页 + 1 整页回退
  assert.ok(logs.some((t) => t.includes('B6') && t.includes('整页')));

  await fetchRecords(); // 下一轮仍先试分页，再回退
  assert.equal(calls.length, 5);
});

test('createMatrixFetcher：忽略矩阵里不存在的场地名；全都不存在就一直整页', async () => {
  const { api, calls } = fakeMatrixApi((params) => {
    const pageNo = Number(params.pageNo ?? 0);
    const pageSize = Number(params.pageSize ?? 200);
    return { records: fullRecords.slice(pageNo * pageSize, pageNo * pageSize + pageSize) };
  });
  const partial = createMatrixFetcher(api, config, '2026-12-10', ['B7', 'X9']);
  await partial();
  const got = await partial();
  assert.deepEqual(got.map((c) => c.name), ['B7']);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].pageSize, 1);

  const none = createMatrixFetcher(api, config, '2026-12-10', ['X9']);
  await none();
  await none();
  assert.equal(calls.length, 4);
  assert.equal(calls[3].pageSize ?? 200, 200);
});

test('grab：第二轮起按分页读矩阵', async () => {
  const { api, calls } = fakeMatrixApi((params, n) => {
    const pageNo = Number(params.pageNo ?? 0);
    const pageSize = Number(params.pageSize ?? 200);
    const slice = fullRecords.slice(pageNo * pageSize, pageNo * pageSize + pageSize);
    // 首轮全不可订，逼出第二轮
    if (n === 1) {
      return { records: slice.map((c) => ({ ...c, rowList: c.rowList.map((r) => ({ ...r, inventory: 0 })) })) };
    }
    return { records: slice };
  });
  const result = await grab(api, config, options({ intervalMs: 5 }));
  assert.equal(result.kind, 'dry-run');
  assert.equal(calls.length, 2); // 首轮整页 + 第二轮 1 个分页（B7,B6 连续）
  assert.deepEqual({ pageNo: calls[1].pageNo, pageSize: calls[1].pageSize }, { pageNo: 5, pageSize: 3 });
});

test('备单矩阵只复用位置，切换到轮询立即分页读取新库存并重选', async () => {
  const { api, calls } = fakeMatrixApi(() => ({
    records: fullRecords.slice(15, 18).map((c) => c.name === 'B7' ? { ...c, rowList: [] } : c),
  }));
  const result = await grab(api, config, options({
    initialRecords: fullRecords, plan: { ...config.plan, courtsNeeded: 1 },
  }));
  assert.equal(result.kind, 'dry-run');
  if (result.kind === 'dry-run') assert.equal(result.selection.plans[0].court, 'B6');
  assert.deepEqual(calls.map(({ pageNo, pageSize }) => [pageNo, pageSize]), [[5, 3]]);
});

test('区域优先任务的备单及分页缺场时只能用完整新矩阵选场', async () => {
  const plan = { ...config.plan, zoneFirst: true, courts: ['B7', 'A7'], courtsNeeded: 1 };
  for (const complete of [true, false]) {
    const partial = fullRecords.filter(c => c.name === 'A7');
    const { api, calls } = fakeMatrixApi(p => ({ records: p.pageSize ? partial : fullRecords }));
    const result = await grab(api, config, options({ plan, initialRecords: complete ? fullRecords : partial }));
    assert.equal(result.kind, 'dry-run');
    if (result.kind === 'dry-run') assert.equal(result.selection.plans[0].court, 'B7');
    assert.equal(calls.length, complete ? 3 : 1);
    assert.equal(calls.at(-1)?.pageSize, undefined);
  }
});

test('区域优先任务整页仍缺优先场地不能自动降到低优先级', async () => {
  const { api, calls } = fakeApi({ matrixPrice: () => ({ records }) });
  const result = await grab(api, config, options({
    plan: { ...config.plan, courts: ['B5', 'B6'], zoneFirst: true, courtsNeeded: 1 },
    singleAttempt: true,
  }));
  assert.notEqual(result.kind, 'dry-run');
  assert.equal(calls.matrixPrice, 1);
});

test('区域优先任务整页缺目标时不保留残缺索引，下一轮重新读完整矩阵', async () => {
  const { api, calls } = fakeMatrixApi((p, n) => ({
    records: n === 1 || p.pageSize ? fullRecords.filter(c => c.name === 'A7') : fullRecords,
  }));
  const result = await grab(api, config, options({
    plan: { ...config.plan, courts: ['B7', 'A7'], zoneFirst: true, courtsNeeded: 1 },
    isAlive: () => calls.length < 3,
  }));
  assert.equal(result.kind, 'dry-run');
  if (result.kind === 'dry-run') assert.equal(result.selection.plans[0].court, 'B7');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].pageSize, undefined);
});

test('区域优先任务在其他场地的备选时段已有本人订单时先核对', async () => {
  const other = { name: 'B3', capacity: 8, rowList: [{ ...row('B3', '14:00', '15:00'), curUserOrder: { orderId: 'o1' } }] };
  const { api, calls } = fakeApi({ matrixPrice: () => ({ records: [...records, other] }) });
  const result = await grab(api, config, options({
    stopIfOwnOrder: true,
    plan: { windows: [['10:00', '12:00'], ['14:00', '16:00']], courts: ['B7'], zoneFirst: true, courtsNeeded: 1 },
  }));
  assert.equal(result.kind, 'already-booked');
  assert.equal(calls.createOrder, undefined);
});

test('多窗口首位原价超限，重选同一优先级顺序内未超限的组合', async () => {
  const first = { ...records[0], rowList: [{ ...row('B7', '14:00', '16:00'), price: 20000 }, ...records[0].rowList] };
  const { api } = fakeApi({ matrixPrice: () => ({ records: [first] }) });
  const result = await grab(api, config, options({
    plan: { windows: [['14:00', '16:00'], ['10:00', '12:00']], courts: ['B7'], zoneFirst: true, courtsNeeded: 1 },
    maxPrice: 17000,
  }));
  assert.equal(result.kind, 'dry-run');
  if (result.kind === 'dry-run') assert.deepEqual(result.selection.window, ['10:00', '12:00']);
});

test('只剩一个有效窗口的区域优先任务仍剔除超限场地', async () => {
  const expensive = { ...records[0], rowList: [{ ...row('B7', '10:00', '12:00'), price: 20000 }] };
  const { api } = fakeApi({ matrixPrice: () => ({ records: [expensive, records[1]] }) });
  const result = await grab(api, config, options({
    plan: { ...config.plan, zoneFirst: true, courtsNeeded: 1 }, maxPrice: 17000,
  }));
  assert.equal(result.kind, 'dry-run');
  if (result.kind === 'dry-run') assert.equal(result.selection.plans[0].court, 'B6');
});

// ---------- 捡漏（watch）专用行为 ----------

const notBookable = [{ name: 'B7', capacity: 8, rowList: [{ ...row('B7', '10:00', '11:00'), inventory: 0 }] }];

test('grab：捡漏时目标场地已有本人订单就立即停，日志不回显订单对象', async () => {
  const logs: string[] = [];
  const { api, calls } = fakeApi({
    matrixPrice: () => ({
      records: [
        { name: 'B7', capacity: 8, rowList: [{ ...row('B7', '10:00', '11:00'), curUserOrder: { orderId: 'o1', contactMobile: '13800138000' } }] },
      ],
    }),
  });
  const result = await grab(api, config, options({ stopIfOwnOrder: true, log: (t) => logs.push(t) }));
  assert.equal(result.kind, 'already-booked');
  assert.equal(calls.matrixPrice, 1);
  assert.match(logs.join(' '), /本人订单/);
  assert.doesNotMatch(logs.join(' '), /13800138000|contactMobile|orderId|o1/);
});

test('grab：本人订单不在目标窗口内不触发停止', async () => {
  const { api } = fakeApi({
    matrixPrice: () => ({
      records: [
        {
          name: 'B7',
          capacity: 8,
          rowList: [{ ...row('B7', '08:00', '09:00'), curUserOrder: { orderId: 'o1' } }, row('B7', '10:00', '11:00'), row('B7', '11:00', '12:00')],
        },
        { name: 'B6', capacity: 8, rowList: [row('B6', '10:00', '11:00'), row('B6', '11:00', '12:00')] },
      ],
    }),
  });
  const result = await grab(api, config, options({ stopIfOwnOrder: true }));
  assert.equal(result.kind, 'dry-run');
});

test('grab：捡漏剔除已开始的窗口，只选还没开始的', async () => {
  const date = '2026-12-10';
  const bothWindows = [
    { name: 'B7', capacity: 8, rowList: [row('B7', '10:00', '11:00'), row('B7', '11:00', '12:00'), row('B7', '14:00', '15:00'), row('B7', '15:00', '16:00')] },
    { name: 'B6', capacity: 8, rowList: [row('B6', '10:00', '11:00'), row('B6', '11:00', '12:00'), row('B6', '14:00', '15:00'), row('B6', '15:00', '16:00')] },
  ];
  const { api } = fakeApi({ matrixPrice: () => ({ records: bothWindows }) });
  const result = await grab(
    api,
    config,
    options({
      date,
      now: () => epochOf(date, '11:00', '+08:00'),
      pruneStarted: true,
      plan: { windows: [['10:00', '12:00'], ['14:00', '16:00']], courts: ['B7', 'B6'], courtsNeeded: 2 },
    }),
  );
  assert.equal(result.kind, 'dry-run');
  if (result.kind === 'dry-run') assert.deepEqual(result.selection.window, ['14:00', '16:00']);
});

test('grab：捡漏时窗口全部已开始返回 all-started，不发请求', async () => {
  const date = '2026-12-10';
  const { api, calls } = fakeApi({ matrixPrice: () => ({ records }) });
  const result = await grab(
    api,
    config,
    options({
      date,
      now: () => epochOf(date, '16:00', '+08:00'),
      pruneStarted: true,
      plan: { windows: [['10:00', '12:00'], ['14:00', '16:00']], courts: ['B7', 'B6'], courtsNeeded: 2 },
    }),
  );
  assert.equal(result.kind, 'all-started');
  assert.equal(calls.matrixPrice, undefined);
});

test('轮询开始、读表后、前置校验后跨过截止时间不得建单', async () => {
  for (const phase of ['start', 'matrix', 'check']) {
    let now = phase === 'start' ? 100 : 90;
    const { api, calls } = fakeApi({
      ...passChecks,
      matrixPrice: () => { if (phase === 'matrix') now = 100; return { records }; },
      conditionCheck: () => { if (phase === 'check') now = 101; return { isPass: true }; },
    });
    await grab(api, config, options({ confirm: true, now: () => now, deadline: 100 }));
    assert.equal(calls.createOrder, undefined);
    if (phase === 'start') assert.equal(calls.matrixPrice, undefined);
    if (phase === 'matrix') assert.equal(calls.conditionCheck, undefined);
  }
});

test('前置校验跨过首窗口截止，重查并且只提交第二窗口', async () => {
  const date = '2026-12-10';
  const cutoff = epochOf(date, '10:00', '+08:00');
  let now = cutoff - 5;
  const { api, args } = recordingApi({
    ...passChecks, matrixPrice: () => ({ records }),
    conditionCheck: () => { now = cutoff; return { isPass: true }; },
    checkSelectedPiece: () => ({ canReserve: true, orderPrice: { originPrice: 8000, discountedPrice: 8000 } }),
  });
  const res = await grab(api, config, options({
    date, now: () => now, deadline: cutoff + 4000, confirm: true, pruneStarted: true,
    plan: { windows: [['10:00', '11:00'], ['11:00', '12:00']], courts: ['B7'], courtsNeeded: 1 },
  }));
  assert.equal(res.kind, 'ordered');
  assert.equal(args.createOrder.length, 1);
  assert.equal(JSON.parse(args.createOrder[0].data.reserveItems)[0].startTime, '11:00');
});

test('显式单次查询保留零等待模式且不会按轮询时限重试', async () => {
  const { api, calls } = fakeApi({ matrixPrice: () => ({ records }), createOrder: passChecks.createOrder });
  const result = await grab(api, config, options({ singleAttempt: true, deadline: 0, confirm: true, fast: true }));
  assert.equal(result.kind, 'ordered');
  assert.equal(calls.createOrder, 1);
  const empty = fakeApi({ matrixPrice: n => ({ records: n === 1 ? [] : records }) });
  await grab(empty.api, config, options({ singleAttempt: true }));
  assert.equal(empty.calls.matrixPrice, 1);
});

test('建单前落盘失败不得发单或绕过保护重试', async () => {
  let saves = 0;
  const { api, calls } = fakeApi({ matrixPrice: () => ({ records }), createOrder: passChecks.createOrder });
  await assert.rejects(grab(api, config, options({
    confirm: true, fast: true,
    beforeCreate: () => { if (++saves === 1) throw new Error('磁盘不可用'); },
  })), /磁盘不可用/);
  assert.equal(saves, 1);
  assert.equal(calls.createOrder, undefined);
});

test('标记建单中时刚好跨截止线，撤销标记并且不提交', async () => {
  let now = 90;
  let creating = false;
  const { api, calls } = fakeApi({ matrixPrice: () => ({ records }), createOrder: passChecks.createOrder });
  await grab(api, config, options({
    now: () => now, deadline: 100, confirm: true, fast: true,
    beforeCreate: () => { creating = true; now = 100; },
    onSlotTaken: () => { creating = false; },
  }));
  assert.equal(calls.createOrder, undefined);
  assert.equal(creating, false);
});

test('grab：捡漏轮询间隔抖动落在 0.7~1.3 倍基础间隔，定时抢场不抖动', async () => {
  const measure = async (jitter: boolean, random: () => number) => {
    const stamps: number[] = [];
    const { api } = fakeApi({ matrixPrice: () => ({ records: notBookable }) });
    await grab(
      api,
      config,
      options({
        intervalMs: 200,
        jitter,
        random,
        deadline: Date.now() + 10_000,
        onPolled: () => stamps.push(Date.now()),
        isAlive: () => stamps.length < 2,
      }),
    );
    return stamps[1] - stamps[0];
  };
  const low = await measure(true, () => 0);
  assert.ok(low >= 135 && low < 200, `0.7×200=140ms，实际 ${low}ms`);
  const high = await measure(true, () => 1);
  assert.ok(high >= 255 && high < 330, `1.3×200=260ms，实际 ${high}ms`);
  const plain = await measure(false, () => 0);
  assert.ok(plain >= 195 && plain < 260, `定时抢场应≈200ms，实际 ${plain}ms`);
});

test('grab：捡漏出错退避上限不小于基础间隔', async () => {
  const { api } = fakeApi({
    matrixPrice: (n) => {
      if (n === 1) throw new TypeError('fetch failed');
      return { records };
    },
  });
  const started = Date.now();
  const result = await grab(
    api,
    config,
    options({ intervalMs: 2100, jitter: true, deadline: started + 4000 }),
  );
  const elapsed = Date.now() - started;
  assert.equal(result.kind, 'dry-run');
  assert.equal(result.attempts, 2);
  // 若退避仍被 2000ms 封顶，这里会只有 ≈2000ms
  assert.ok(elapsed >= 2095, `退避应 ≥ 基础间隔 2100ms，实际 ${elapsed}ms`);
});

// ---------- 储值卡 ----------

const cardCells = [
  { court: 'B7', startTime: '20:00', endTime: '21:00', price: 8000, sku: 'sku-1', pieceId: 1, reserveId: 'r1' },
  { court: 'B7', startTime: '21:00', endTime: '22:00', price: 8000, sku: 'sku-1', pieceId: 2, reserveId: 'r2' },
];
const cardItem = { discountType: 'CARDS', code: '63322412', name: '大牛卡', actualDiscountAmount: 1920, id: 'x' };

/** 记录入参的假接口 */
function recordingApi(script: Record<string, (args: any) => unknown>) {
  const args: Record<string, any[]> = {};
  const api = new Proxy({} as Api, {
    get: (_, name: string) => name === 'then' ? undefined : async (arg: unknown) => {
      (args[name] ??= []).push(arg);
      const fn = script[name];
      if (!fn) throw new Error(`没预期会调用 ${name}`);
      return fn(arg);
    },
  });
  return { api, args };
}

const cardConfig: AppConfig = { ...config, cardPay: true };
const unpaid = { order: { orderId: 'o-9', status: 'UNPAID', price: 16000, companyId: 777, orderCancelTime: 0, subOrders: [] } };

test('立即建单遵守配置限价和请求限价，非法限额也不得建单', async () => {
  for (const maxPrice of [undefined, 15999, NaN, Infinity, 20000.5]) {
    const { api, calls } = fakeApi({ createOrder: () => unpaid });
    await assert.rejects(placeOrder(api, { ...config, maxPrice: 15000 }, {
      date: '2026-12-15', cells: cardCells, mobile: '', fast: true, maxPrice,
    }), OrderRefusedError);
    assert.equal(calls.createOrder, undefined);
  }
});

test('建单回包缺少订单号时不得再选场', async () => {
  for (const response of [{}, { order: { status: 'UNPAID' } }, { order: { orderId: '' } }]) {
    const { api, calls } = fakeApi({
      ...passChecks, matrixPrice: () => ({ records }),
      createOrder: (n) => n === 1 ? response : unpaid,
    });
    await assert.rejects(grab(api, config, options({ confirm: true })), OrderUnknownError);
    assert.equal(calls.createOrder, 1);
  }
});

test('拿到订单号后日志抛错不重下单', async (t) => {
  const warning = t.mock.method(console, 'error', () => {});
  const { api, calls } = fakeApi({ ...passChecks, matrixPrice: () => ({ records }) });
  const result = await grab(api, config, options({
    confirm: true,
    log: (text) => { if (text.includes('建单成功') && calls.createOrder === 1) throw new Error('写日志失败'); },
  }));
  assert.equal(result.kind, 'ordered');
  assert.equal(calls.createOrder, 1);
  assert.equal(warning.mock.callCount(), 1);
});

test('服务端计价上涨后超过授权，不按旧价发送建单', async () => {
  const { api, calls } = fakeApi({
    ...passChecks,
    matrixPrice: () => ({ records }),
    checkSelectedPiece: () => ({ canReserve: true, orderPrice: { originPrice: 35000, discountedPrice: 30000 } }),
  });
  await assert.rejects(grab(api, config, options({ maxPrice: 33000, confirm: true })), OrderRefusedError);
  assert.equal(calls.createOrder, undefined);
});

test('复核原价已变化时不能继续使用旧的卡价和场次建单', async () => {
  const { api, calls } = fakeApi({
    ...passChecks,
    optimumDiscount: () => quote,
    checkSelectedPiece: () => ({ canReserve: true, orderPrice: { originPrice: 17000, discountedPrice: 14960 } }),
  });
  await assert.rejects(placeOrder(api, cardConfig, { ...cardRequest, fast: false }), OrderRefusedError);
  assert.equal(calls.createOrder, undefined);
});

const quote = { discountItems: [cardItem], originPrice: 16000, discountedPrice: 14080 };
const cardRequest = { date: '2026-12-15', cells: cardCells, mobile: '', fast: true };

test('备单卡价仅复用同馆、同日、逐格一致且金额合规的完整报价', async () => {
  const prepared = {
    date: '2026-12-15', stadiumId: 1, propertyValueId: 2,
    candidates: [{ cells: structuredClone(cardCells), card: quote }],
  };
  const fresh = { ...quote, discountedPrice: 13900 };
  const attempt = async (preparedCards: typeof prepared) => {
    const { api, args } = recordingApi({
      optimumDiscount: () => fresh, createOrder: () => unpaid,
      startCardPay: () => ({ status: 'PAID' }),
    });
    await placeOrder(api, cardConfig, { ...cardRequest, preparedCards, maxCardPayment: 14080, allowFullPrice: false });
    return [args.optimumDiscount?.length ?? 0, args.createOrder[0].data.payment];
  };
  assert.deepEqual(await attempt(prepared), [0, 14080]);
  const different = [
    { ...prepared, date: '2026-12-16' }, { ...prepared, stadiumId: 9 }, { ...prepared, propertyValueId: 9 },
    ...[{ court: 'B4' }, { sku: 'other' }, { pieceId: 3 }, { reserveId: 'other' }, { startTime: '19:00' }].map(change =>
      ({ ...prepared, candidates: [{ cells: [cardCells[0], { ...cardCells[1], ...change }], card: quote }] })),
    { ...prepared, candidates: [{ cells: [{ ...cardCells[0], price: 7900 }, { ...cardCells[1], price: 8100 }], card: quote }] },
    ...[{ discountedPrice: 14081 }, { originPrice: 15999 }, { discountItems: [] },
      { discountItems: [{ ...cardItem, discountType: 'COUPON' }] }].map(change =>
      ({ ...prepared, candidates: [{ cells: cardCells, card: { ...quote, ...change } }] })),
  ];
  for (const candidate of different) assert.deepEqual(await attempt(candidate), [1, 13900]);
});

const cardWindows = [
  { name: 'B3', capacity: 6, rowList: [row('B3', '14:00', '16:00')] },
  { name: 'B7', capacity: 6, rowList: [row('B7', '10:00', '12:00')] },
];
const cardOnly = (): GrabOptions => options({
  plan: { windows: [['14:00', '16:00'], ['10:00', '12:00']], courts: ['B7', 'B3'], courtsNeeded: 1, zoneFirst: true },
  maxPrice: 8000, maxCardPayment: 7000, confirm: true, allowFullPrice: false,
});
const cardChecks = {
  matrixPrice: () => ({ records: cardWindows }),
  conditionCheck: () => ({ isPass: true }),
  checkSelectedPiece: () => ({ canReserve: true, orderPrice: { originPrice: 8000, discountedPrice: 8000 } }),
  totalDiscountItems: () => ({ discountItems: [cardItem] }),
  optimumDiscount: ({ reserveItems }: { reserveItems: { reserveId: string }[] }) => ({
    ...quote, originPrice: 8000, discountedPrice: reserveItems[0].reserveId === 'B3-14:00' ? 7500 : 5500,
  }),
  createOrder: () => ({ order: { ...unpaid.order, price: 8000, payment: 0 } }),
  startCardPay: () => ({ status: 'PAID', payment: 5500 }),
};

test('仅备单卡价被明确拒绝后才撤销建单标记，重查库存和卡价，未知结果停单', async () => {
  const preparedCards = {
    date: '2026-12-10', stadiumId: 1, propertyValueId: 2,
    candidates: [{
      cells: [{ court: 'B3', startTime: '14:00', endTime: '16:00', price: 8000, sku: 'sku', pieceId: 1, reserveId: 'B3-14:00' }],
      card: { ...quote, originPrice: 8000, discountedPrice: 6000 },
    }],
  };
  for (const ret of [
    ['FAIL_BIZ_DISCOUNT_INVALID::优惠失效'],
    ['FAIL_BIZ_DISCOUNT_INVALID', 'FAIL_SYS_TIMEOUT'],
    ['FAIL_BIZ_DISCOUNT_INVALID::TIMEOUT'],
    [['FAIL_BIZ_DISCOUNT_INVALID'] as unknown as string],
  ]) {
    const events: string[] = [];
    let first = true;
    const { api, args } = recordingApi({
      ...cardChecks,
      matrixPrice: () => { events.push('库存'); return { records: cardWindows }; },
      optimumDiscount: () => { events.push('询价'); return { ...quote, originPrice: 8000, discountedPrice: 5500 }; },
      createOrder: ({data}) => {
        events.push('建单' + data.payment);
        if (first) {
          first = false;
          throw new MtopError('拒单', 'createOrder', ret);
        }
        return cardChecks.createOrder();
      },
    });
    const run = grab(api, cardConfig, { ...cardOnly(), fast: true, preparedCards,
      beforeCreate: () => events.push('标记'), onSlotTaken: () => events.push('清除') });
    if (ret[0] === 'FAIL_BIZ_DISCOUNT_INVALID::优惠失效') {
      assert.equal((await run).kind, 'ordered');
      assert.deepEqual(events, ['库存', '标记', '建单6000', '清除', '库存', '询价', '标记', '建单5500']);
      assert.equal(args.startCardPay.length, 1);
    } else {
      await assert.rejects(run, OrderUnknownError);
      assert.deepEqual(events, ['库存', '标记', '建单6000']);
      assert.equal(args.startCardPay, undefined);
    }
  }
});

for (const fast of [true, false]) {
  test(`限卡价多窗口在同轮跳过超卡限额的首选，${fast ? '极速' : '普通'}模式只提交合格组合`, async () => {
    const { api, args } = recordingApi(cardChecks);
    const events: string[] = [];
    const result = await grab(api, cardConfig, {
      ...cardOnly(), fast,
      onHit: (s) => events.push(s.plans[0].court),
      beforeCreate: () => events.push('create'),
      onCreated: (_order, payload) => events.push(payload.reserveIds[0]),
    });
    assert.equal(result.kind, 'ordered');
    if (result.kind === 'ordered') assert.deepEqual(result.selection.window, ['10:00', '12:00']);
    assert.deepEqual(events, ['B3', 'B7', 'create', 'B7-10:00']);
    assert.equal(args.matrixPrice.length, 1);
    assert.equal(args.optimumDiscount.length, 2);
    assert.equal(args.createOrder.length, 1);
    assert.equal(args.createOrder[0].data.payment, 5500);
    assert.equal(args.startCardPay.length, 1);
  });
}

test('所有候选都无可用卡价时询价一轮即停，不按原价下单', async () => {
  const { api, args } = recordingApi({ ...cardChecks, optimumDiscount: () => ({ discountItems: [] }) });
  await assert.rejects(grab(api, cardConfig, cardOnly()), /没有符合支付上限的储值卡报价/);
  assert.equal(args.optimumDiscount.length, 2);
  assert.equal(args.matrixPrice.length, 1);
  assert.equal(args.createOrder, undefined);
});

test('卡价不合格可换候选，但未确认建单结果不得继续试下一场', async () => {
  const { api, args } = recordingApi({
    ...cardChecks,
    optimumDiscount: () => ({ ...quote, originPrice: 8000, discountedPrice: 5500 }),
    createOrder: () => { throw new Error('timeout'); },
  });
  await assert.rejects(grab(api, cardConfig, cardOnly()), OrderUnknownError);
  assert.equal(args.optimumDiscount.length, 1);
  assert.equal(args.createOrder.length, 1);
});

test('已发单遇明确无库存，要回到下一轮读取库存，不允许按旧矩阵尝试下一组合', async () => {
  const { api, args } = recordingApi({
    ...cardChecks,
    optimumDiscount: () => ({ ...quote, originPrice: 8000, discountedPrice: 5500 }),
    createOrder: () => { throw new MtopError('无库存', 'trade.order.create', ['FAIL_BIZ_PIECE_INVENTORY_NONE']); },
  });
  const res = await grab(api, cardConfig, { ...cardOnly(), singleAttempt: true });
  assert.equal(res.kind, 'not-enough');
  assert.equal(args.optimumDiscount.length, 1);
  assert.equal(args.createOrder.length, 1);
});

test('仅限卡价时，缺失报价、折后价越限和无效值不建单', async () => {
  for (const discountedPrice of [undefined, 14081, 14079.5, 0]) {
    const { api, calls } = fakeApi({
      optimumDiscount: () => ({ ...quote, discountedPrice }),
      createOrder: () => unpaid,
    });
    await assert.rejects(placeOrder(api, cardConfig, {
      ...cardRequest, maxCardPayment: 14080, allowFullPrice: false,
    }), OrderRefusedError);
    assert.equal(calls.createOrder, undefined);
    assert.equal(calls.startCardPay, undefined);
  }
});

test('已授权原价建待付单时，超限卡价不得用于扣款', async () => {
  const { api, args } = recordingApi({ optimumDiscount: () => quote, createOrder: () => unpaid });
  await placeOrder(api, cardConfig, { ...cardRequest, maxCardPayment: 14000, allowFullPrice: true });
  assert.equal(args.createOrder[0].data.payment, 16000);
  assert.equal(args.startCardPay, undefined);
});

test('订单返回原价 250 元、未付为零时可按 220 元卡价付款，先保存订单再扣卡', async () => {
  const sequence: string[] = [];
  const { api } = fakeApi({
    optimumDiscount: () => ({ ...quote, originPrice: 25000, discountedPrice: 22000 }),
    createOrder: () => ({ order: { ...unpaid.order, price: 25000, payment: 0 } }),
    startCardPay: () => { sequence.push('pay'); return { status: 'PAID', payment: 22000 }; },
  });
  const result = await placeOrder(api, cardConfig, {
    ...cardRequest, cells: cardCells.map((c) => ({ ...c, price: 12500 })),
    maxPrice: 25000, allowFullPrice: false, maxCardPayment: 22000,
    onCreated: (order, payload) => sequence.push(order.orderId + '-' + payload.data.payment),
  });
  assert.deepEqual(sequence, ['o-9-22000', 'pay']);
  assert.equal(result.cardPay?.paid, true);
});

test('关键落盘失败保留已经建好的订单，不付、不重发', async () => {
  const { api, calls } = fakeApi({
    matrixPrice: () => ({ records }),
    optimumDiscount: () => ({ ...quote, originPrice: 32000 }),
    createOrder: passChecks.createOrder,
  });
  const res = await grab(api, cardConfig, options({
    fast: true, confirm: true, onCreated: () => { throw new Error('磁盘不可用'); },
  }));
  assert.equal(res.kind, 'ordered');
  if (res.kind !== 'ordered') return;
  assert.equal(res.placed.order.orderId, 'o-1');
  assert.match(paymentNote(res.placed, '07:15'), /核对/);
  assert.equal(calls.createOrder, 1);
  assert.equal(calls.startCardPay, undefined);
});

test('建单实际金额不符时保留原单、不自动付款', async () => {
  const { api, calls } = fakeApi({
    optimumDiscount: () => quote,
    createOrder: () => ({ order: { ...unpaid.order, price: 17000 } }),
  });
  const res = await placeOrder(api, cardConfig, cardRequest);
  assert.equal(res.order.orderId, 'o-9');
  assert.equal(calls.startCardPay, undefined);
  assert.match(paymentNote(res, '07:15'), /核对/);
});

test('支付响应超时或缺失状态时告知核对，不能提示直接补款', async () => {
  for (const pay of [() => { throw new Error('timeout'); }, () => ({})]) {
    const { api, calls } = fakeApi({ optimumDiscount: () => quote, createOrder: () => unpaid, startCardPay: pay });
    const result = await placeOrder(api, cardConfig, cardRequest);
    assert.equal(result.cardPay?.unknown, true);
    assert.match(paymentNote(result, '07:15'), /核对/);
    assert.doesNotMatch(paymentNote(result, '07:15'), /手动支付|手动付款/);
    assert.equal(calls.startCardPay, 1);
  }
});

test('支付返回已支付相关业务错误时先核对，不提示补款', async () => {
  const { api } = fakeApi({
    optimumDiscount: () => quote, createOrder: () => unpaid,
    startCardPay: () => { throw new MtopError('订单已支付', 'startCardPay', ['FAIL_BIZ_ORDER_PAID::订单已支付']); },
  });
  const res = await placeOrder(api, cardConfig, cardRequest);
  assert.equal(res.cardPay?.unknown, true);
  assert.doesNotMatch(paymentNote(res, '07:15'), /手动支付|手动付款/);
});

test('不带卡建单若状态已付款，不提示再次支付', async () => {
  const { api } = fakeApi({ createOrder: () => ({ order: { ...unpaid.order, status: 'PAID' } }) });
  const res = await placeOrder(api, config, cardRequest);
  assert.match(paymentNote(res, '07:15'), /已支付/);
  assert.doesNotMatch(paymentNote(res, '07:15'), /请在/);
});

test('支付成功后写通知日志抛错不会误报储值卡失败', async (t) => {
  const warning = t.mock.method(console, 'error', () => {});
  const { api, calls } = fakeApi({
    optimumDiscount: () => quote, createOrder: () => unpaid, startCardPay: () => ({ status: 'PAID', payment: 14080 }),
  });
  const result = await placeOrder(api, cardConfig, {
    ...cardRequest, onStep: () => { if (calls.startCardPay) throw new Error('日志错误'); },
  });
  assert.equal(result.cardPay?.paid, true);
  assert.equal(calls.startCardPay, 1);
  assert.equal(warning.mock.callCount(), 1);
});

test('储值卡：带卡折扣建单并立即用余额支付', async () => {
  const { api, args } = recordingApi({
    optimumDiscount: () => ({ discountItems: [cardItem], discountedPrice: 14080, originPrice: 16000 }),
    createOrder: () => unpaid,
    startCardPay: () => ({ status: 'PAID', payment: 14080, cardShowInfo: { balance: 100000 } }),
  });
  const placed = await placeOrder(api, cardConfig, { date: '2026-12-15', cells: cardCells, mobile: '', fast: true });

  assert.equal(args.optimumDiscount[0].originalPrice, 16000);
  assert.equal(args.optimumDiscount[0].reserveItems[1].reserveId, 'r2');
  const data = args.createOrder[0].data;
  assert.equal(data.totalAmount, 16000);
  assert.equal(data.payment, 14080);
  assert.equal(data.mainTotalPayment, 14080);
  assert.deepEqual(JSON.parse(data.discountItems), [cardItem]);
  assert.deepEqual(args.startCardPay[0], {
    orderId: 'o-9',
    franchiseCompanyId: 777,
    selectedDiscountItems: [cardItem],
    cardId: '63322412',
  });
  assert.deepEqual(placed.cardPay, { paid: true, payment: 14080, balance: 100000 });
});

test('储值卡：非极速模式下有卡不因「有可用优惠」拒单', async () => {
  const { api, args } = recordingApi({
    checkSelectedPiece: () => ({ canReserve: true, message: null, orderPrice: { originPrice: 16000, discountedPrice: 16000 } }),
    conditionCheck: () => ({ isPass: true }),
    totalDiscountItems: () => ({ discountItems: [cardItem] }),
    optimumDiscount: () => ({ discountItems: [cardItem], discountedPrice: 14080, originPrice: 16000 }),
    createOrder: () => unpaid,
    startCardPay: () => ({ status: 'PAID', payment: 14080 }),
  });
  const placed = await placeOrder(api, cardConfig, { date: '2026-12-15', cells: cardCells, mobile: '' });
  assert.equal(args.createOrder.length, 1);
  assert.equal(placed.cardPay?.paid, true);
});

test('储值卡：支付失败不抛错、不重试，订单照常返回', async () => {
  const { api, args } = recordingApi({
    optimumDiscount: () => ({ discountItems: [cardItem], discountedPrice: 14080, originPrice: 16000 }),
    createOrder: () => unpaid,
    startCardPay: () => { throw new MtopError('余额不足', 'startCardPay', ['FAIL_BIZ_X::余额不足']); },
  });
  const placed = await placeOrder(api, cardConfig, { date: '2026-12-15', cells: cardCells, mobile: '', fast: true });
  assert.equal(args.startCardPay.length, 1);
  assert.equal(placed.order.orderId, 'o-9');
  assert.equal(placed.cardPay?.paid, false);
  assert.match(placed.cardPay?.error ?? '', /余额不足/);
});

test('储值卡：优惠结果不是单张储值卡时按原价建单、不支付', async () => {
  const { api, args } = recordingApi({
    optimumDiscount: () => ({
      discountItems: [{ discountType: 'COUPON', code: 'c1', actualDiscountAmount: 500 }],
      discountedPrice: 15500,
      originPrice: 16000,
    }),
    createOrder: () => unpaid,
  });
  const placed = await placeOrder(api, cardConfig, { date: '2026-12-15', cells: cardCells, mobile: '', fast: true });
  const data = args.createOrder[0].data;
  assert.equal(data.payment, 16000);
  assert.equal(data.discountItems, '[]');
  assert.equal(placed.cardPay, undefined);
});

test('储值卡：未开启 cardPay 时不调优惠计算', async () => {
  const { api, args } = recordingApi({ createOrder: () => unpaid });
  const placed = await placeOrder(api, config, { date: '2026-12-15', cells: cardCells, mobile: '', fast: true });
  assert.equal(args.optimumDiscount, undefined);
  assert.equal(placed.cardPay, undefined);
});

test('orderNotice：带星期、场地号、储值卡付款和订单尾号', () => {
  const selection = { window: ['20:00', '22:00'], plans: [{ court: 'B7', cells: [] }], totalPrice: 25000 } as any;
  const placed = { order: { orderId: 'demo-order-9001' }, payload: {}, cancelAt: 0, cardPay: { paid: true, payment: 22000, balance: 336024 } } as any;
  assert.deepEqual(orderNotice('2026-12-15', selection, placed, '07:15'), {
    title: '抢到并已付款',
    text: '12-15 周二 20:00-22:00 · B7｜已用储值卡支付 ¥220，余额 ¥3360.24｜订单 …9001',
  });
});

test('grab：捡漏按 pruneBeforeStartMs 剔除已过各自截止线的窗口，按优先级选剩下的', async () => {
  const start = (t: string) => epochOf('2026-12-12', t, '+08:00');
  // 现在 = 10:00 窗口的 24 小时线之后、11:00 窗口的 24 小时线之前
  const now = start('10:30') - 24 * 3600_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const { api } = fakeApi({ matrixPrice: () => ({ records }) });
    const result = await grab(api, config, options({
      date: '2026-12-12',
      plan: { windows: [['10:00', '11:00'], ['11:00', '12:00']], courts: ['B7'], courtsNeeded: 1 },
      deadline: now + 2000,
      pruneStarted: true,
      pruneBeforeStartMs: 24 * 3600_000,
    }));
    assert.equal(result.kind, 'dry-run');
    assert.deepEqual((result as any).selection.window, ['11:00', '12:00']);
  } finally {
    Date.now = realNow;
  }
});

test('grab：pruneFromLastHour 让 2 小时时段盯到最后 1 小时的全额退款线', async () => {
  const start = (t: string) => epochOf('2026-12-12', t, '+08:00');
  // 现在 = 10:00 的 24 小时线之后、11:00 的 24 小时线之前
  const now = start('10:30') - 24 * 3600_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const { api } = fakeApi({ matrixPrice: () => ({ records }) });
    const run = (pruneFromLastHour?: boolean) =>
      grab(api, config, options({
        date: '2026-12-12',
        plan: { windows: [['10:00', '12:00']], courts: ['B7'], courtsNeeded: 1 },
        deadline: now + 2000,
        pruneStarted: true,
        pruneBeforeStartMs: 24 * 3600_000,
        pruneFromLastHour,
      }));
    const kept = await run(true);
    assert.equal(kept.kind, 'dry-run');
    assert.deepEqual((kept as any).selection.window, ['10:00', '12:00']);
    assert.equal((await run()).kind, 'all-started');
  } finally {
    Date.now = realNow;
  }
});

test('watchHotFrom：取最早窗口的全额退款线再往前 12 小时', () => {
  const plan = { windows: [['14:00', '16:00'], ['10:00', '12:00']] as [string, string][], courts: ['B7'], courtsNeeded: 1 };
  assert.equal(watchHotFrom('2026-12-12', plan, '+08:00'), Date.parse('2026-12-10T22:00:00+08:00'));
});

test('grab：slowUntil 之前用低频间隔，之后回到基础间隔', async () => {
  const at: number[] = [];
  const { api } = fakeApi({ matrixPrice: () => { at.push(Date.now()); return { records: [] }; } });
  const t0 = Date.now();
  await grab(api, config, options({ deadline: t0 + 400, intervalMs: 5, slowUntil: t0 + 150, slowIntervalMs: 60 }));
  const gaps = at.slice(1).map((t, i) => t - at[i]);
  assert.ok(gaps[0] >= 55, `低频阶段间隔应约 60ms，实际 ${gaps[0]}`);
  assert.ok(gaps[gaps.length - 1] < 30, `高峰阶段应回到基础间隔，实际 ${gaps[gaps.length - 1]}`);
});

const flexPlan: GrabOptions['plan'] = {
  courts: ['B7', 'B4', 'A7'],
  windows: [['14:00', '16:00'], ['10:00', '12:00'], ['12:00', '14:00'], ['16:00', '18:00']],
  courtsNeeded: 2, zoneFirst: true, allowSingleFallback: true,
};

function flexRows(slots: string[]): MatrixCourt[] {
  return flexPlan.courts.map(name => ({
    name, capacity: 6,
    rowList: [10, 12, 14, 16].flatMap(start => [start, start + 1].map(hour => ({
      ...row(name, hour + ':00', (hour + 1) + ':00'), price: 12500, originPrice: 12500,
      inventory: Number(slots.includes(name + '-' + start)),
    }))),
  }));
}

function flexOptions(overrides: Partial<GrabOptions> = {}): GrabOptions {
  return options({ date: '2099-12-20', plan: flexPlan, maxPrice: 50000, maxCardPayment: 44000,
    confirm: true, fast: true, allowFullPrice: true, singleAttempt: true, ...overrides });
}

function flexApi(matrix: MatrixCourt[], script: Record<string, (p: any) => unknown> = {}) {
  return recordingApi({
    ...cardChecks,
    matrixPrice: () => ({ records: matrix }),
    optimumDiscount: ({ originalPrice }) => ({ ...quote, originPrice: originalPrice, discountedPrice: originalPrice === 50000 ? 44000 : 22000 }),
    checkSelectedPiece: ({ reserveItems }) => ({ canReserve: true, orderPrice: {
      originPrice: reserveItems.length * 12500, discountedPrice: reserveItems.length * 11000,
    } }),
    createOrder: ({ data }) => ({ order: { ...unpaid.order, price: data.totalAmount, payment: 0 } }),
    startCardPay: () => ({ status: 'PAID', payment: 22000 }),
    ...script,
  });
}

for (const fast of [true, false]) {
  test(`双场优先：${fast ? '极速' : '普通'}轮询宁取同一时段两块 B 场，不将午后单块和 A 区混排在前`, async () => {
    const { api, args } = flexApi(flexRows(['B7-14', 'A7-14', 'B7-10', 'B4-10']), {
      startCardPay: () => ({ status: 'PAID', payment: 44000 }),
    });
    const res = await grab(api, cardConfig, flexOptions({ fast }));
    assert.equal(res.kind, 'ordered');
    if (res.kind !== 'ordered') return;
    assert.deepEqual(res.selection.window, ['10:00', '12:00']);
    assert.deepEqual(res.placed.payload.reserveIds, ['B7-10:00', 'B7-11:00', 'B4-10:00', 'B4-11:00']);
    assert.equal(args.createOrder.length, 1);
    assert.equal(args.startCardPay.length, 1);
    assert.equal(args.createOrder[0].data.payment, 44000);
  });

  test(`双场优先：${fast ? '极速' : '普通'}轮询各时段最多一块场时只订首选完整单场`, async () => {
    const { api, args } = flexApi(flexRows(['B7-14', 'B4-10', 'B7-16']));
    const res = await grab(api, cardConfig, flexOptions({ fast }));
    assert.equal(res.kind, 'ordered');
    if (res.kind !== 'ordered') return;
    assert.deepEqual(res.placed.payload.reserveIds, ['B7-14:00', 'B7-15:00']);
    assert.equal(args.optimumDiscount[0].originalPrice, 25000);
    assert.equal(args.createOrder[0].data.payment, 22000);
    assert.equal(args.startCardPay.length, 1);
    assert.equal(args.createOrder.length, 1);
  });
}

test('双场优先：单场降级不能使用双场卡款上限，超卡限一分只建待付单', async () => {
  const { api, args } = flexApi(flexRows(['B7-14']), {
    optimumDiscount: () => ({ ...quote, originPrice: 25000, discountedPrice: 22001 }),
  });
  const result = await grab(api, cardConfig, flexOptions());
  assert.equal(result.kind, 'ordered');
  assert.equal(args.createOrder[0].data.payment, 25000);
  assert.equal(args.createOrder[0].data.discountItems, '[]');
  assert.equal(args.startCardPay, undefined);
});

test('双场优先：卡价不合格但授权原价时优先订两块，不能改扣单场', async () => {
  const { api, args } = flexApi(flexRows(['B7-14', 'B4-14']), {
    optimumDiscount: () => ({ ...quote, originPrice: 50000, discountedPrice: 44001 }),
  });
  const result = await grab(api, cardConfig, flexOptions());
  assert.equal(result.kind, 'ordered');
  assert.equal(args.createOrder[0].data.payment, 50000);
  assert.equal(args.startCardPay, undefined);
});

test('双场优先：仅授权卡价时，所有双场报价超限才能改为单场，复核单场限额', async () => {
  const { api, args } = flexApi(flexRows(['B7-14', 'B4-14', 'B7-10', 'B4-10']), {
    optimumDiscount: ({ originalPrice, reserveItems }) => ({
      ...quote, originPrice: originalPrice,
      discountedPrice: originalPrice === 50000 ? 44001 : reserveItems[0].reserveId.startsWith('B7') ? 22001 : 22000,
    }),
  });
  const result = await grab(api, cardConfig, flexOptions({ allowFullPrice: false }));
  assert.equal(result.kind, 'ordered');
  if (result.kind !== 'ordered') return;
  assert.deepEqual(args.optimumDiscount.map(a => a.originalPrice), [50000, 50000, 25000, 25000]);
  assert.deepEqual(result.placed.payload.reserveIds, ['B4-14:00', 'B4-15:00']);
  assert.equal(args.createOrder.length, 1);
  assert.equal(args.startCardPay.length, 1);
});

test('双场优先：第一张双场订单明确无库存后重新查到只剩一块，按单场原价上限建单', async () => {
  let count = 0;
  const { api, args } = flexApi([], {
    matrixPrice: () => ({ records: flexRows(++count === 1 ? ['B7-14', 'B4-14'] : ['B4-14']) }),
    optimumDiscount: () => ({ discountItems: [] }),
    createOrder: ({ data }) => {
      if (count === 1) throw new MtopError('无库存', 'trade.order.create', ['FAIL_BIZ_PIECE_INVENTORY_NONE']);
      return { order: { ...unpaid.order, price: data.totalAmount, payment: 0 } };
    },
  });
  const result = await grab(api, cardConfig, flexOptions({ singleAttempt: false, isAlive: () => count < 3 }));
  assert.equal(result.kind, 'ordered');
  assert.equal(count, 2);
  assert.deepEqual(args.createOrder.map(p => p.data.totalAmount), [50000, 25000]);
  assert.equal(args.startCardPay, undefined);
});

test('双场优先：因单场价格超原价限额不可合并双场时改订合格单场', async () => {
  const matrix = flexRows(['B7-14', 'B4-14']);
  matrix[0].rowList[4].price = 13000;
  matrix[1].rowList[4].price = 12000;
  const { api, args } = flexApi(matrix, { optimumDiscount: () => ({ discountItems: [] }) });
  const result = await grab(api, cardConfig, flexOptions());
  assert.equal(result.kind, 'ordered');
  assert.equal(args.createOrder[0].data.payment, 24500);
  assert.equal(args.startCardPay, undefined);
});

test('双场优先：库存缺页或场次号重复不得误订两块', async () => {
  const pair = flexRows(['B7-14', 'B4-14']);
  pair[1].rowList[4].reserveId = pair[0].rowList[4].reserveId;
  const { api, args } = flexApi(pair);
  await grab(api, cardConfig, flexOptions());
  assert.equal(args.createOrder, undefined);
  const missing = flexApi(flexRows(['B7-14']).slice(0, 1));
  await grab(missing.api, cardConfig, flexOptions());
  assert.equal(missing.args.createOrder, undefined);
});

test('双场优先：双场建单结果未知停止，不再订次选或单场', async () => {
  const { api, args } = flexApi(flexRows(['B7-14', 'B4-14', 'B7-10', 'B4-10']), {
    createOrder: () => { throw new Error('timeout'); },
  });
  await assert.rejects(grab(api, cardConfig, flexOptions({ singleAttempt: false })), OrderUnknownError);
  assert.equal(args.createOrder.length, 1);
  assert.equal(args.matrixPrice.length, 1);
  assert.equal(args.startCardPay, undefined);
});

test('双场优先：限额按整数分向下取整，无效参数不能放大授权', () => {
  assert.deepEqual(limitsForSelection(50001, 44001, 1), { maxPrice: 25000, maxCardPayment: 22000 });
  assert.deepEqual(limitsForSelection(50000, 44000, 2), { maxPrice: 50000, maxCardPayment: 44000 });
  assert.deepEqual(limitsForSelection(50000, undefined, 1), { maxPrice: 25000, maxCardPayment: 0 });
  assert.deepEqual(limitsForSelection(50000, 44000, 3), { maxPrice: 0, maxCardPayment: 0 });
  assert.deepEqual(limitsForSelection(NaN, 44000, 2), { maxPrice: 0, maxCardPayment: 0 });
});

const specifiedPlan: GrabOptions['plan'] = {
  windows: [['14:00', '18:00'], ['10:00', '12:00']],
  courts: ['B7', 'B4', 'B3', 'B2'], courtsNeeded: 2, zoneFirst: true,
  choices: [
    { courts: ['B7'], window: ['14:00', '18:00'] },
    { courts: ['B4'], window: ['14:00', '18:00'] },
    { courts: ['B4', 'B3'], window: ['10:00', '12:00'] },
    { courts: ['B4', 'B2'], window: ['10:00', '12:00'] },
    { courts: ['B3', 'B2'], window: ['10:00', '12:00'] },
  ],
};

function specifiedRows(slots: string[]): MatrixCourt[] {
  return specifiedPlan.courts.map(name => ({
    name, capacity: 6,
    rowList: [10, 11, 14, 15, 16, 17].map(hour => ({
      ...row(name, hour + ':00', (hour + 1) + ':00'), price: 12500, originPrice: 12500,
      inventory: Number(slots.includes(name + '-' + hour)),
    })),
  }));
}

const specifiedOptions = (overrides: Partial<GrabOptions> = {}) => flexOptions({ plan: specifiedPlan, ...overrides });
const b7 = ['B7-14', 'B7-15', 'B7-16', 'B7-17'];
const b4 = ['B4-14', 'B4-15', 'B4-16', 'B4-17'];
const morning = ['B4-10', 'B4-11', 'B3-10', 'B3-11', 'B2-10', 'B2-11'];

for (const fast of [false, true]) {
  test(`指定组合：${fast ? '极速' : '普通'}同场四小时优先，按整单 500 元和 440 元授权`, async () => {
    const { api, args } = flexApi(specifiedRows([...b7, ...b4, ...morning]), {
      startCardPay: () => ({ status: 'PAID', payment: 44000 }),
    });
    const result = await grab(api, cardConfig, specifiedOptions({ fast }));
    assert.equal(result.kind, 'ordered');
    if (result.kind !== 'ordered') return;
    assert.deepEqual(result.selection.plans.map(p => p.court), ['B7']);
    assert.deepEqual(result.placed.payload.reserveIds, ['B7-14:00', 'B7-15:00', 'B7-16:00', 'B7-17:00']);
    assert.equal(args.optimumDiscount[0].originalPrice, 50000);
    assert.equal(args.createOrder[0].data.payment, 44000);
    assert.equal(args.startCardPay.length, 1);
    assert.equal(args.createOrder.length, 1);
  });
}

test('指定组合：B7 只有半场时换 B4 同场四小时，不能拼两块场', async () => {
  const { api, args } = flexApi(specifiedRows(['B7-14', 'B7-15', ...b4, ...morning]), {
    optimumDiscount: () => ({ ...quote, originPrice: 50000, discountedPrice: 44001 }),
  });
  const result = await grab(api, cardConfig, specifiedOptions());
  assert.equal(result.kind, 'ordered');
  if (result.kind !== 'ordered') return;
  assert.deepEqual(result.placed.payload.reserveIds, ['B4-14:00', 'B4-15:00', 'B4-16:00', 'B4-17:00']);
  assert.equal(args.createOrder[0].data.payment, 50000);
  assert.equal(args.startCardPay, undefined);
});

test('指定组合：下午都不完整时只允许指定早场双块，不含 B7 早场', async () => {
  const { api, args } = flexApi(specifiedRows(['B7-14', 'B7-15', 'B4-16', 'B4-17',
    'B7-10', 'B7-11', 'B3-10', 'B3-11', 'B2-10', 'B2-11']), {
    optimumDiscount: () => ({ discountItems: [] }),
  });
  const result = await grab(api, cardConfig, specifiedOptions());
  assert.equal(result.kind, 'ordered');
  if (result.kind !== 'ordered') return;
  assert.deepEqual(result.placed.payload.reserveIds, ['B3-10:00', 'B3-11:00', 'B2-10:00', 'B2-11:00']);
  assert.equal(args.createOrder.length, 1);
});

test('指定组合：下午两小时优先于上午双场，上午只剩单场也可以成交', async () => {
  const plan: GrabOptions['plan'] = {
    ...specifiedPlan, windows: [...specifiedPlan.windows, ['16:00', '18:00']],
    choices: [
      ...specifiedPlan.choices!.slice(0, 2),
      { courts: ['B4'], window: ['16:00', '18:00'] },
      ...specifiedPlan.choices!.slice(2),
      { courts: ['B2'], window: ['10:00', '12:00'] },
    ],
  };
  for (const [slots, expected] of [
    [[...b4.slice(2), ...morning], ['B4-16:00', 'B4-17:00']],
    [morning.slice(-2), ['B2-10:00', 'B2-11:00']],
  ]) {
    const { api, args } = flexApi(specifiedRows(slots));
    const result = await grab(api, cardConfig, specifiedOptions({ plan }));
    assert.equal(result.kind, 'ordered');
    if (result.kind !== 'ordered') return;
    assert.deepEqual(result.placed.payload.reserveIds, expected);
    assert.equal(args.createOrder.length, 1);
    assert.equal(args.createOrder[0].data.payment, 22000);
  }
});

test('指定组合：只有未授权的两小时单场或缺页时，不启用灵活双场的隐式回退', async () => {
  for (const matrix of [
    specifiedRows(['B4-10', 'B4-11', 'B7-14', 'B7-15']),
    specifiedRows([...b7, ...morning]).slice(0, 3),
  ]) {
    const { api, args } = flexApi(matrix);
    const result = await grab(api, cardConfig, specifiedOptions({ plan: { ...specifiedPlan, allowSingleFallback: true } }));
    assert.equal(result.kind, 'not-enough');
    assert.equal(args.createOrder, undefined);
    assert.equal(args.startCardPay, undefined);
  }
});

test('指定组合：用户明确列出的两小时单场只按 250 元和 220 元上限执行', async () => {
  const plan: GrabOptions['plan'] = { ...specifiedPlan, choices: [
    ...specifiedPlan.choices!, { window: ['10:00', '12:00'], courts: ['B4'] },
  ] };
  const { api, args } = flexApi(specifiedRows(['B4-10', 'B4-11']), {
    optimumDiscount: () => ({ ...quote, originPrice: 25000, discountedPrice: 22001 }),
  });
  const result = await grab(api, cardConfig, specifiedOptions({ plan }));
  assert.equal(result.kind, 'ordered');
  assert.equal(args.createOrder[0].data.payment, 25000);
  assert.equal(args.startCardPay, undefined);
});

test('指定组合：首选明确无货后重查并按新库存换场，未知结果不再换场', async () => {
  let reads = 0;
  const { api, args } = flexApi([], {
    matrixPrice: () => ({ records: specifiedRows(++reads === 1 ? [...b7, ...b4, ...morning] : morning.slice(2)) }),
    createOrder: () => {
      if (reads === 1) throw new MtopError('售罄', 'trade.order.create', ['FAIL_BIZ_PIECE_INVENTORY_NONE']);
      throw new Error('timeout');
    },
  });
  await assert.rejects(grab(api, cardConfig, specifiedOptions({ singleAttempt: false })), OrderUnknownError);
  assert.equal(reads, 2);
  assert.equal(args.createOrder.length, 2);
  assert.deepEqual(args.createOrder.map(x => JSON.parse(x.data.businessInfo).reserveIds), [
    ['B7-14:00', 'B7-15:00', 'B7-16:00', 'B7-17:00'],
    ['B3-10:00', 'B3-11:00', 'B2-10:00', 'B2-11:00'],
  ]);
  assert.equal(args.startCardPay, undefined);
});

test('指定组合：同一场地可在整段四小时和兜底两小时分别出现，仅采用有效整段', async () => {
  const plan: GrabOptions['plan'] = {
    ...specifiedPlan, windows: [...specifiedPlan.windows, ['14:00', '16:00']],
    choices: [...specifiedPlan.choices!, { courts: ['B7'], window: ['14:00', '16:00'] }],
  };
  for (const [slots, price] of [[b7, 44000], [b7.slice(0, 2), 22000]] as const) {
    const { api, args } = flexApi(specifiedRows(slots), {
      startCardPay: () => ({status: 'PAID', payment: price}),
    });
    const result = await grab(api, cardConfig, specifiedOptions({ plan }));
    assert.equal(result.kind, 'ordered');
    assert.equal(args.createOrder.length, 1);
    assert.equal(args.createOrder[0].data.payment, price);
    assert.equal(args.startCardPay.length, 1);
  }
});

test('指定组合：同轮命中后场地与授权不一致时发单前须终止', async () => {
  const { api, args } = flexApi(specifiedRows([...b7, ...b4, ...morning]));
  await assert.rejects(grab(api, cardConfig, specifiedOptions({
    onHit: selection => { selection.plans[0].court = 'A1'; },
  })), OrderRefusedError);
  assert.equal(args.createOrder, undefined);
  assert.equal(args.startCardPay, undefined);
});

test('指定组合：双场未开售或缺货时只按指定的午间单场兜底，不放宽到其他午间场地', async () => {
  const plan: GrabOptions['plan'] = {
    ...specifiedPlan, windows: [...specifiedPlan.windows, ['12:00', '14:00']],
    choices: [...specifiedPlan.choices!, { courts: ['B3'], window: ['12:00', '14:00'] }],
  };
  const matrix = specifiedRows(morning);
  for (const c of matrix) {
    for (const r of c.rowList) r.inSell = 'NO_AVALIABLE_FOR_SALE';
    c.rowList.push(...[12, 13].map(h => ({ ...row(c.name, h + ':00', (h + 1) + ':00'), price: 12500, originPrice: 12500 })));
  }
  const { api, args } = flexApi(matrix);
  const result = await grab(api, cardConfig, specifiedOptions({ plan }));
  assert.equal(result.kind, 'ordered');
  if (result.kind !== 'ordered') return;
  assert.deepEqual(result.placed.payload.reserveIds, ['B3-12:00', 'B3-13:00']);
  assert.equal(args.createOrder[0].data.payment, 22000);
});
