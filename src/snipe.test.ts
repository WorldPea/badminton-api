import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Api, MatrixCourt, MatrixRow } from './api.ts';
import { estimateOffset, localNow, ServerClock } from './clock.ts';
import type { Transport } from './transport.ts';
import { LoginExpiredError, MtopError } from './mtop.ts';
import { DEFAULT_CONFIG } from './config.ts';
import { select, type Plan } from './select.ts';
import { classifyShot, fireChain, prearm, selectionOf, shotsText, snipeTargets, traceTime, type ChainOptions, type SnipeCandidate } from './snipe.ts';

function row(startTime: string, endTime: string, over: Partial<MatrixRow> = {}): MatrixRow {
  return {
    startTime,
    endTime,
    inventory: 1,
    price: 25000,
    originPrice: 25000,
    pieceId: 1,
    reserveId: `r-${startTime}`,
    commodityId: 'sku',
    mergedCells: 1,
    inSell: 'NO_AVALIABLE_FOR_SALE',
    lock: false,
    overdue: false,
    curUserOrder: null,
    ...over,
  };
}

const court = (name: string, rows: MatrixRow[]): MatrixCourt => ({ name, capacity: 6, rowList: rows });

test('snipeTargets：开售前（inSell 未开售）也列出候选，库存 0 的死场剔除，按窗口再按场地排', () => {
  const records = [
    court('B5', [row('20:00', '22:00', { inventory: 0 }), row('18:00', '20:00')]),
    court('B6', [row('20:00', '22:00'), row('18:00', '20:00')]),
    court('B7', [row('20:00', '22:00'), row('18:00', '20:00', { lock: true })]),
  ];
  const plan = { windows: [['20:00', '22:00'], ['18:00', '20:00']] as [string, string][], courts: ['B7', 'B6', 'B5'], courtsNeeded: 1 };
  assert.deepEqual(
    snipeTargets(records, plan).map((t) => `${t.window[0]} ${t.court}`),
    ['20:00 B7', '20:00 B6', '18:00 B6', '18:00 B5'],
  );
});

const weekend: Plan = {
  courts: 'B7 B6 B5 B4 B3 B2 A7 A6 A5 A4 A3 A2'.split(' '),
  windows: [['14:00', '16:00'], ['10:00', '12:00'], ['12:00', '14:00'], ['16:00', '18:00']],
  courtsNeeded: 1,
  zoneFirst: true,
};

function weekendRecords(saturday: boolean): MatrixCourt[] {
  const b: Record<string, number[]> = saturday
    ? { B7: [10, 12], B6: [10, 12], B5: [10, 12], B4: [10, 12], B3: [10, 12, 14, 16], B2: [10, 12] }
    : { B7: [12, 14, 16], B6: [12], B5: [12], B4: [10, 12, 14, 16], B3: [10, 12], B2: [10, 12] };
  return weekend.courts.map((name) => {
    const slots = b[name] ?? [12];
    return court(name, slots.flatMap((start) => [start, start + 1].map((h) =>
      row(h + ':00', (h + 1) + ':00', { price: 12500, originPrice: 12500, reserveId: name + '-' + h }),
    )));
  });
}

test('12 月 19、20 日周末库存回放，区域、时段、场号全序，备单和开售后重选一致', () => {
  for (const [saturday, expected] of [
    [true, 'B3@14 B7@10 B6@10 B5@10 B4@10 B3@10 B2@10 B7@12 B6@12 B5@12 B4@12 B3@12 B2@12 B3@16 A7@12 A6@12 A5@12 A4@12 A3@12 A2@12'],
    [false, 'B7@14 B4@14 B4@10 B3@10 B2@10 B7@12 B6@12 B5@12 B4@12 B3@12 B2@12 B7@16 B4@16 A7@12 A6@12 A5@12 A4@12 A3@12 A2@12'],
  ] as const) {
    const records = weekendRecords(saturday);
    const targets = snipeTargets(records, weekend);
    assert.deepEqual(targets.map((t) => t.court + '@' + t.window[0].slice(0, 2)), expected.split(' '));
    for (const c of records) for (const r of c.rowList) r.inSell = 'AVALIABLE_FOR_SALE';
    for (const t of targets) {
      const selected = select(records, weekend)!;
      assert.equal(selected.plans[0].court, t.court);
      assert.deepEqual(selected.window, t.window);
      assert.equal(selected.totalPrice, 25000);
      records.find((c) => c.name === t.court)!.rowList.find((r) => r.startTime === t.window[0])!.inventory = 0;
    }
    assert.equal(select(records, weekend), null);
  }
});

test('备单保留同场不同时段，但不重复提交同一组合', () => {
  const plan = { ...weekend, courts: ['B3', 'B3'], windows: [...weekend.windows, weekend.windows[0]] };
  assert.equal(snipeTargets(weekendRecords(true), plan).length, 4);
});

test('备单复用整页、原价超限不询价，最多同时询三组且不乱序', async () => {
  const records = weekendRecords(true);
  records.find((c) => c.name === 'B3')!.rowList.find((r) => r.startTime === '14:00')!.price++;
  let full: MatrixCourt[] = [];
  let peak = 0;
  let n = 0;
  let inFlight = 0;
  const api = {
    matrixPrice: async () => ({ records }),
    optimumDiscount: async () => {
      peak = Math.max(peak, ++inFlight);
      const seq = n++;
      await new Promise((resolve) => setTimeout(resolve, seq === 0 ? 10 : 1));
      inFlight--;
      return { ...cand('B3').card!, discountedPrice: 22000 + seq };
    },
  } as unknown as Api;
  const candidates = await prearm(api, { ...DEFAULT_CONFIG, cardPay: true }, '2026-12-19', weekend, () => {}, {
    maxPrice: 25000,
    onRecords: (rows) => { full = rows; },
  });
  assert.equal(peak, 3);
  assert.equal(n, 19);
  assert.equal(full, records);
  assert.equal(candidates.length, 19);
  assert.equal(candidates[0].court, 'B7');
  assert.equal(candidates[0].card?.discountedPrice, 22000);
  assert.equal(candidates[18].court, 'A2');
});

test('读取库存发现本人订单时，询价之前可立即中止', async () => {
  const api = { matrixPrice: async () => ({ records: weekendRecords(true) }) } as unknown as Api;
  await assert.rejects(prearm(api, DEFAULT_CONFIG, '2026-12-19', weekend, () => {}, {
    onRecords: () => { throw new Error('核对已有订单'); },
  }), /核对已有订单/);
});

test('区域优先备单缺少目标场地时回到查库存，不自动降低顺位', async () => {
  const records = weekendRecords(true).filter((c) => c.name !== 'B3');
  const api = { matrixPrice: async () => ({ records }) } as unknown as Api;
  const candidates = await prearm(api, DEFAULT_CONFIG, '2026-12-19', weekend, () => {});
  assert.equal(candidates.length, 0);
});

test('备单截止后不再等待慢询价或补写卡价，未授权原价的候选不可发单', async () => {
  const quote = Promise.withResolvers<NonNullable<SnipeCandidate['card']>>();
  const api = {
    matrixPrice: async () => ({ records: weekendRecords(true) }),
    optimumDiscount: () => quote.promise,
  } as unknown as Api;
  const timer = setTimeout(() => quote.resolve(cand('B3').card!), 200);
  const candidates = await prearm(api, { ...DEFAULT_CONFIG, cardPay: true }, '2026-12-19', weekend, () => {}, {
    quoteUntil: Date.now() + 5,
  });
  clearTimeout(timer);
  quote.resolve(cand('B3').card!);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(candidates.length, 20);
  assert.ok(candidates.every((c) => c.card === null));
  const { api: writer, sent } = chainApi(['ok']);
  await fireChain(writer, opts(candidates, { allowFullPrice: false }));
  assert.equal(sent.length, 0);
});

const bizError = (ret: string) => new MtopError('x', 'mtop.sports.centre.c.trade.order.create', [ret]);

test('classifyShot：按 2026-12-09 实测的错误码分类', () => {
  assert.equal(classifyShot(bizError('FAIL_BIZ_PIECE_INVENTORY_NONE::[2026-12-15 20:00]时间段已被预订，请重新选择')), 'taken');
  assert.equal(classifyShot(bizError('FAIL_BIZ_ACTION_TOO_FREQUENT::订单创建 操作过于频繁')), 'busy');
  assert.equal(classifyShot(bizError('FAIL_BIZ_ORDER_CREATE_RATE_LIMIT::下单频率过快')), 'cooldown');
  assert.equal(classifyShot(bizError('FAIL_BIZ_RESERVE_MAX_DAY_OFFSET::最多不能预定超过6天的场次')), 'retry');
  assert.equal(classifyShot(bizError('FAIL_BIZ_NOT_ON_SALE::该场次不可订')), 'retry');
  assert.equal(classifyShot(bizError('FAIL_SYS_SERVICE_TIMEOUT::超时')), 'unknown');
  assert.equal(classifyShot(new Error('请求超时')), 'unknown');
  assert.equal(classifyShot(bizError('FAIL_BIZ_DISCOUNT_INVALID::优惠不可用')), 'card');
});

test('estimateOffset：取往返最短的 3 个样本的偏差中位数', () => {
  const est = estimateOffset([
    { offset: 100, rtt: 200 },
    { offset: 8, rtt: 13 },
    { offset: 6, rtt: 14 },
    { offset: 10, rtt: 15 },
    { offset: -50, rtt: 120 },
  ]);
  assert.deepEqual(est, { offset: 8, rtt: 13, samples: 5 });
});

/** 假网关：服务器时间 = 本机 + offset，回包前先等 delayMs（往返就是这么长） */
function clockTransport(offset: number, delayMs: number): Transport {
  return async () => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    return { status: 200, text: JSON.stringify({ data: { t: String(Math.round(localNow() + offset)) } }), setCookies: [] };
  };
}

test('ServerClock：复核校时合并上一次的样本，往返更长的新样本带不偏结果', async () => {
  let transport = clockTransport(30, 0);
  const clock = new ServerClock((url, req) => transport(url, req));
  await clock.calibrate(12);
  transport = clockTransport(-200, 25);
  const merged = await clock.calibrate(4, true);
  assert.equal(merged.samples, 16);
  assert.ok(Math.abs(merged.offset - 30) <= 3, `合并后偏差 ${merged.offset}`);
  const alone = await clock.calibrate(4);
  assert.equal(alone.samples, 4);
  assert.ok(alone.offset < -150, `不合并时偏差 ${alone.offset}`);
});

const cand = (court: string, card = true): SnipeCandidate => ({
  window: ['20:00', '22:00'],
  court,
  cells: [{ court, startTime: '20:00', endTime: '22:00', price: 25000, sku: 'sku', pieceId: 1, reserveId: `r-${court}` }],
  card: card
    ? { discountItems: [{ discountType: 'CARDS', code: 'c1', actualDiscountAmount: 3000 }], discountedPrice: 22000, originPrice: 25000 }
    : null,
});

/** 按顺序应答 createOrder，并记下每一发的 payload */
function chainApi(answers: (Error | 'ok')[]) {
  const sent: Record<string, unknown>[] = [];
  const api = {
    async createOrder(p: { data: Record<string, unknown> }) {
      sent.push(p.data);
      const a = answers[sent.length - 1];
      if (!a) throw new Error('多发了一发');
      if (a instanceof Error) throw a;
      return { order: { orderId: `o-${sent.length}`, status: 'UNPAID', price: 22000, orderCancelTime: 0, subOrders: [] } };
    },
  } as unknown as Api;
  return { api, sent };
}

const opts = (candidates: SnipeCandidate[], over: Partial<ChainOptions> = {}): ChainOptions => ({
  stadiumId: 1,
  date: '2026-12-15',
  mobile: '13800138000',
  candidates,
  releaseAt: 0,
  // 默认开售后 200ms 发出：已过开售前余量，按开售后的规则分类
  now: () => 200,
  maxShots: 6,
  deadline: 1000,
  ...over,
});

test('fireChain：未开售被拒就同一场再打，打中即停', async () => {
  const { api, sent } = chainApi([bizError('FAIL_BIZ_NOT_ON_SALE::未开售'), 'ok']);
  const r = await fireChain(api, opts([cand('B7'), cand('B6')]));
  assert.equal(r.kind, 'ordered');
  assert.equal(r.kind === 'ordered' && r.candidate.court, 'B7');
  assert.equal(sent.length, 2);
  assert.equal(sent[1].businessInfo, JSON.stringify({ reserveIds: ['r-B7'] }));
});

test('fireChain：B7 被订走立刻改打 B6，带的是 B6 自己的场次与折扣', async () => {
  const { api, sent } = chainApi([bizError('FAIL_BIZ_PIECE_INVENTORY_NONE::已被预订'), 'ok']);
  const r = await fireChain(api, opts([cand('B7'), cand('B6')]));
  assert.equal(r.kind === 'ordered' && r.candidate.court, 'B6');
  assert.equal(sent[1].businessInfo, JSON.stringify({ reserveIds: ['r-B6'] }));
  assert.equal(sent[1].payment, 22000);
});

test('fireChain：候选全被订走 → exhausted，可以转轮询兜底', async () => {
  const taken = bizError('FAIL_BIZ_PIECE_INVENTORY_NONE::已被预订');
  const { api } = chainApi([taken, taken]);
  const r = await fireChain(api, opts([cand('B7'), cand('B6')]));
  assert.equal(r.kind, 'exhausted');
  assert.equal(r.shots.length, 2);
});

test('fireChain：超时或系统错误 → unknown，绝不再发', async () => {
  const { api, sent } = chainApi([bizError('FAIL_SYS_SERVICE_TIMEOUT::超时'), 'ok']);
  const r = await fireChain(api, opts([cand('B7'), cand('B6')]));
  assert.equal(r.kind, 'unknown');
  assert.equal(sent.length, 1);
});

test('fireChain：成功冷却码（说明之前有单建成了）→ unknown', async () => {
  const { api } = chainApi([bizError('FAIL_BIZ_ORDER_CREATE_RATE_LIMIT::下单频率过快')]);
  assert.equal((await fireChain(api, opts([cand('B7')]))).kind, 'unknown');
});

test('fireChain：明确允许时储值卡被拒可去掉折扣按原价再打', async () => {
  const { api, sent } = chainApi([bizError('FAIL_BIZ_DISCOUNT_INVALID::优惠不可用'), 'ok']);
  const r = await fireChain(api, opts([cand('B7')], { allowFullPrice: true }));
  assert.equal(r.kind, 'ordered');
  assert.equal(sent[0].payment, 22000);
  assert.equal(sent[1].payment, 25000);
  assert.equal(r.kind === 'ordered' && r.candidate.card, null);
});

test('重试后仅明确无货或锁失败才交给库存重选，使用最终一发的时间和组合', async () => {
  for (const [code, kind] of [['FAIL_BIZ_PIECE_INVENTORY_NONE', 'taken'], ['FAIL_BIZ_PIECE_LOCKED', 'locked']]) {
    const { api, sent } = chainApi([
      bizError('FAIL_BIZ_RESERVE_MAX_DAY_OFFSET'), bizError('FAIL_BIZ_NOT_ON_SALE'), bizError(code),
    ]);
    const r = await fireChain(api, opts([cand('B7'), cand('B4')], {
      refreshAfter: 1, releaseAt: 1000, deadline: 2000, now: () => 1000 + sent.length * 200,
    }));
    assert.equal(r.kind, 'exhausted');
    if (r.kind !== 'exhausted') return;
    assert.deepEqual(r.rejected, { court: 'B7', window: ['20:00','22:00'], sent: 1400, kind });
    assert.equal(sent.length, 3);
  }
});

test('fireChain：打满发数就停', async () => {
  const notYet = bizError('FAIL_BIZ_NOT_ON_SALE::未开售');
  const { api, sent } = chainApi([notYet, notYet, notYet]);
  const r = await fireChain(api, opts([cand('B7')], { maxShots: 3 }));
  assert.equal(r.kind, 'exhausted');
  if (r.kind === 'exhausted') assert.equal(r.rejected, undefined);
  assert.equal(sent.length, 3);
});

test('fireChain：过了截止时刻不再补枪', async () => {
  let t = 0;
  const { api, sent } = chainApi([bizError('FAIL_BIZ_NOT_ON_SALE::未开售'), 'ok']);
  const r = await fireChain(api, opts([cand('B7')], { now: () => (t += 600), deadline: 1000 }));
  assert.equal(r.kind, 'exhausted');
  assert.equal(sent.length, 1);
});

test('fireChain：登录失效直接抛出', async () => {
  const { api } = chainApi([new LoginExpiredError('x', ['FAIL_SYS_SESSION_EXPIRED'])]);
  await assert.rejects(fireChain(api, opts([cand('B7')])), LoginExpiredError);
});

/** 带 traceId 的拒单：网关收到时刻 = releaseAt(0) + at */
const bizErrorAt = (ret: string, at: number) =>
  new MtopError('x', 'mtop.sports.centre.c.trade.order.create', [ret], { traceId: `2147827e${String(1796868076995 + at)}5302e26e9` });

test('traceTime：从 traceId 取网关收到请求的毫秒时刻', () => {
  assert.equal(traceTime('2147827e17968680769955302e26e9'), 1796868076995);
  assert.equal(traceTime('bad'), undefined);
  assert.equal(traceTime(undefined), undefined);
});

test('classifyShot：开售前到达的业务拒单一律重打，只有「已被预订」算被抢、系统错误仍算未知', () => {
  assert.equal(classifyShot(bizError('FAIL_BIZ_PIECE_LOCKED::场次库存锁定'), true), 'retry');
  assert.equal(classifyShot(bizError('FAIL_BIZ_DISCOUNT_INVALID::优惠不可用'), true), 'retry');
  assert.equal(classifyShot(bizError('FAIL_BIZ_PIECE_INVENTORY_NONE::已被预订'), true), 'taken');
  assert.equal(classifyShot(bizError('FAIL_BIZ_ACTION_TOO_FREQUENT::操作过于频繁'), true), 'busy');
  assert.equal(classifyShot(bizError('FAIL_SYS_SERVICE_TIMEOUT::超时'), true), 'unknown');
  assert.equal(classifyShot(bizError('FAIL_BIZ_PIECE_LOCKED::场次库存锁定'), false), 'taken');
});

test('fireChain：开售前到达（按 traceId）被拒就同一场带卡再打，并记下到达时刻', async () => {
  const release = 1796868076995;
  const { api, sent } = chainApi([bizErrorAt('FAIL_BIZ_PIECE_LOCKED::场次库存锁定', -140), 'ok']);
  const r = await fireChain(api, opts([cand('B7'), cand('B6')], { releaseAt: release, now: () => release + 60, deadline: release + 1000 }));
  assert.equal(r.kind === 'ordered' && r.candidate.court, 'B7');
  assert.equal(sent[1].businessInfo, JSON.stringify({ reserveIds: ['r-B7'] }));
  assert.equal(sent[1].payment, 22000);
  assert.equal(r.shots[0].arrivedAt, -140);
  assert.match(shotsText(r.shots), /#1 B7 发 T\+60ms 到 T-140ms 回 T\+60ms FAIL_BIZ_PIECE_LOCKED::场次库存锁定/);
});

test('fireChain：同样的拒单在开售余量之后到达，按被抢处理换下一块', async () => {
  const release = 1796868076995;
  const { api, sent } = chainApi([bizErrorAt('FAIL_BIZ_PIECE_LOCKED::场次库存锁定', 150), 'ok']);
  const r = await fireChain(api, opts([cand('B7'), cand('B6')], { releaseAt: release, now: () => release + 140, deadline: release + 1000 }));
  assert.equal(r.kind === 'ordered' && r.candidate.court, 'B6');
  assert.equal(sent.length, 2);
});

test('fireChain：拿不到 traceId 时按发出时刻判开售前', async () => {
  const { api, sent } = chainApi([bizError('FAIL_BIZ_PIECE_LOCKED::场次库存锁定'), 'ok']);
  const r = await fireChain(api, opts([cand('B7'), cand('B6')], { now: () => 50 }));
  assert.equal(r.kind === 'ordered' && r.candidate.court, 'B7');
  assert.equal(sent.length, 2);
});

const LOCK = 'FAIL_BIZ_PIECE_USER_RESERVE_LOCK_FAILED::系统繁忙';

test('准点发送前检查原价上限、卡价上限，优惠失败不擅自回退原价', async () => {
  for (const guard of [{ maxPrice: 24000 }, { maxPrice: NaN }, { maxCardPayment: 21999 }]) {
    const { api, sent } = chainApi(['ok']);
    const r = await fireChain(api, opts([cand('B7')], { ...guard, allowFullPrice: false }));
    assert.equal(sent.length, 0);
    assert.equal(r.kind, 'exhausted');
  }
  const { api, sent } = chainApi([bizError('FAIL_BIZ_DISCOUNT_INVALID::优惠不可用'), 'ok']);
  const r = await fireChain(api, opts([cand('B7')]));
  assert.equal(r.kind, 'exhausted');
  assert.equal(sent.length, 1);
});

test('换候选时按原价限额重新验证，每次发单前都必须通过最后检查', async () => {
  const { api, sent } = chainApi([bizError('FAIL_BIZ_PIECE_INVENTORY_NONE'), 'ok']);
  const expensive = cand('B6');
  expensive.cells[0].price++;
  let checks = 0;
  await assert.rejects(fireChain(api, opts([cand('B7'), expensive, cand('B5')], {
    maxPrice: 25000, maxCardPayment: 22000,
    beforeCreate: () => { if (++checks === 2) throw new Error('cancelled'); },
  })), /cancelled/);
  assert.equal(sent.length, 1);
  const retry = chainApi(['ok']);
  const r = await fireChain(retry.api, opts([expensive, cand('B5')], { maxPrice: 25000, allowFullPrice: true }));
  assert.equal(r.kind === 'ordered' && r.candidate.court, 'B5');
});

test('明确锁失败立即回查，连续两次明确无货也应停止使用旧库存', async () => {
  const none = bizError('FAIL_BIZ_PIECE_INVENTORY_NONE');
  for (const rejects of [[bizError(LOCK)], [bizError('FAIL_BIZ_PIECE_LOCKED')], [none, none]]) {
    const { api, sent } = chainApi([...rejects, 'ok']);
    const r = await fireChain(api, opts([cand('B7'), cand('B6'), cand('A7')], { refreshAfter: 2, now: () => 50 }));
    assert.equal(r.kind, 'exhausted');
    assert.equal(sent.length, rejects.length);
  }
});

test('已启用重查的任务，提前到达时明确卡价拒绝也不能原地重打失效卡价', async () => {
  const { api, sent } = chainApi([bizError('FAIL_BIZ_DISCOUNT_INVALID::优惠不可用'), 'ok']);
  let invalidated = false;
  const r = await fireChain(api, opts([cand('B7')], {
    refreshAfter: 2, now: () => 50, allowFullPrice: false,
    onCardRejected: () => { invalidated = true; },
  }));
  assert.equal(r.kind, 'exhausted');
  assert.equal(sent.length, 1);
  assert.ok(invalidated);
});

test('原价授权仅允许待付单，超卡付上限时不使用该卡价', async () => {
  const { api, sent } = chainApi(['ok']);
  const r = await fireChain(api, opts([cand('B7')], { allowFullPrice: true, maxCardPayment: 21999, maxPrice: 25000 }));
  assert.equal(r.kind === 'ordered' && r.candidate.card, null);
  assert.equal(sent[0].payment, 25000);
});

test('未识别的业务响应或混合错误即使在开售前也不重复下单', async () => {
  for (const e of [
    bizError('FAIL_BIZ_NEW_CODE::库存服务异常'),
    new MtopError('混合错误', 'createOrder', ['FAIL_BIZ_PIECE_INVENTORY_NONE', 'FAIL_BIZ_NEW_CODE']),
  ]) {
    const { api, sent } = chainApi([e, 'ok']);
    const r = await fireChain(api, opts([cand('B7'), cand('B6')], { now: () => 50 }));
    assert.equal(r.kind, 'unknown');
    assert.equal(sent.length, 1);
  }
});

test('建单响应缺少有效订单号必须停在结果未知', async () => {
  for (const order of [undefined, { orderId: '' }]) {
    const api = { createOrder: async () => ({ order }) } as unknown as Api;
    const r = await fireChain(api, opts([cand('B7'), cand('A5')]));
    assert.equal(r.kind, 'unknown');
    assert.equal(r.shots.length, 1);
  }
});

test('classifyShot：锁失败过了开售后 150ms 才回就换场，不论何时到达；更早回仍按开售前重打', () => {
  // 2026-12-11 演练 1 第一发：到 T-131、回 T+376
  assert.equal(classifyShot(bizError(LOCK), true, 376), 'locked');
  assert.equal(classifyShot(bizError(LOCK), false, 400), 'locked');
  assert.equal(classifyShot(bizError(LOCK), true, 120), 'retry');
});

test('fireChain：锁失败把这块场挪到末尾先打下一块，下一块被订走再回头打它', async () => {
  const { api, sent } = chainApi([bizError(LOCK), bizError('FAIL_BIZ_PIECE_INVENTORY_NONE::已被预订'), 'ok']);
  const r = await fireChain(api, opts([cand('B5'), cand('B4')], { now: () => 400 }));
  assert.deepEqual(
    sent.map((d) => d.businessInfo),
    ['B5', 'B4', 'B5'].map((c) => JSON.stringify({ reserveIds: [`r-${c}`] })),
  );
  assert.equal(r.kind === 'ordered' && r.candidate.court, 'B5');
});

const weekendFlex = { ...weekend, courtsNeeded: 2, allowSingleFallback: true };
const flexLimits = { allowSingleFallback: true, maxPrice: 50000, maxCardPayment: 44000, allowFullPrice: true, refreshAfter: 1 };

test('首选时段先抢两块再抢一块，没场才按原规则选其他时段，备单和开售后重选一致', () => {
  const plan: Plan = { ...weekendFlex, preferFirstWindow: true,
    windows: [['10:00', '12:00'], ['14:00', '16:00'], ['12:00', '14:00'], ['16:00', '18:00']] };
  const records = plan.courts.map(name => court(name, plan.windows.flatMap(([start, end]) => {
    const available = start === '10:00' ? ['A7', 'A6'] : ['B7', 'B6'];
    return available.includes(name) ? [row(start, end, { reserveId: name + start })] : [];
  })));
  const verify = (start: string, courts: string[]) => {
    const first = snipeTargets(records, plan, 50000)[0];
    assert.deepEqual([first.window[0], first.court], [start, courts.join('/')]);
    const open = structuredClone(records);
    for (const c of open) for (const r of c.rowList) r.inSell = 'AVALIABLE_FOR_SALE';
    const choice = select(open, plan, 50000)!;
    assert.deepEqual([choice.window[0], choice.plans.map(p => p.court)], [start, courts]);
    assert.equal(choice.totalPrice, courts.length * 25000);
  };
  verify('10:00', ['A7', 'A6']);
  records.find(c => c.name === 'A6')!.rowList[0].inventory = 0;
  verify('10:00', ['A7']);
  assert.equal(snipeTargets(records, weekendFlex, 50000)[0].window[0], '14:00');
  records.find(c => c.name === 'A7')!.rowList[0].inventory = 0;
  verify('14:00', ['B7', 'B6']);
});

test('晚场双场优先，B1 排在 A 区后面，最后仅余 B1 时按单场限额成交', async () => {
  const plan: Plan = { ...weekendFlex, windows: [['20:00', '22:00']], courts: [...weekend.courts, 'B1'] };
  const records = plan.courts.map(name => court(name, [row('20:00', '22:00', {
    reserveId: name, inventory: Number(['B7', 'A5', 'B1'].includes(name)),
  })]));
  const targets = () => snipeTargets(records, plan, 50000);
  assert.deepEqual(targets().map(t => t.court), ['B7/A5']);
  records[0].rowList[0].inventory = 0;
  assert.deepEqual(targets().map(t => t.court), ['A5/B1']);
  for (const c of records) c.rowList[0].inSell = 'AVALIABLE_FOR_SALE';
  assert.deepEqual(select(records, plan, 50000)?.plans.map(p => p.court), ['A5', 'B1']);
  records.find(c => c.name === 'A5')!.rowList[0].inventory = 0;
  assert.deepEqual(select(records, plan, 50000)?.plans.map(p => p.court), ['B1']);
  assert.equal(select(records, { ...plan, courts: weekend.courts }, 50000), null);
  assert.equal(select(records, { ...plan, allowSingleFallback: false }, 50000), null);
  const { api, sent } = chainApi(['ok']);
  const limits = { ...flexLimits, allowFullPrice: false };
  const only = targets()[0];
  await fireChain(api, opts([{ ...only, card: null }], limits));
  await fireChain(api, opts([{ ...only, card: { ...cand('B1').card!, discountedPrice: 22001 } }], limits));
  assert.equal(sent.length, 0);
  await fireChain(api, opts([{ ...only, card: cand('B1').card }], limits));
  assert.deepEqual(sent.map(s => [s.totalAmount, s.payment]), [[25000, 22000]]);
});

test('灵活双场周日备单按时段只询最高优的一对，四格合并一单并还原两块场地', async () => {
  const quotes: string[][] = [];
  const api = {
    matrixPrice: async () => ({ records: weekendRecords(false) }),
    optimumDiscount: async ({ reserveItems, originalPrice }: { reserveItems: { reserveId: string }[]; originalPrice: number }) => {
      quotes.push(reserveItems.map(r => r.reserveId));
      return { ...cand('B7').card!, originPrice: originalPrice, discountedPrice: 44000 };
    },
  } as unknown as Api;
  const candidates = await prearm(api, { ...DEFAULT_CONFIG, cardPay: true }, '2026-12-20', weekendFlex, () => {});
  assert.deepEqual(candidates.map(c => c.court+'@'+c.window[0]), ['B7/B4@14:00','B4/B3@10:00','B7/B6@12:00','B7/B4@16:00']);
  assert.equal(quotes.length, 4);
  assert.deepEqual(quotes[0], ['B7-14','B7-15','B4-14','B4-15']);
  const { api: writer, sent } = chainApi(['ok']);
  const result = await fireChain(writer, opts(candidates, flexLimits));
  assert.equal(result.kind, 'ordered');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payment, 44000);
  assert.equal(sent[0].totalAmount, 50000);
  assert.deepEqual(JSON.parse(sent[0].businessInfo as string).reserveIds, ['B7-14','B7-15','B4-14','B4-15']);
  const selected = selectionOf(result.candidate);
  assert.equal(selected.hours, 4);
  assert.deepEqual(selected.plans.map(p => [p.court, p.cells.length]), [['B7',2],['B4',2]]);
});

test('灵活双场备单只有其他时段够两块时，不会先订更喜欢的单场', () => {
  const records = weekendRecords(true);
  assert.deepEqual(snipeTargets(records, weekendFlex).map(c => c.court+'@'+c.window[0]), ['B7/B6@10:00','B7/B6@12:00']);
  for (const name of weekend.courts) {
    if (name !== 'B3') records.find(c => c.name === name)!.rowList.forEach(r => { r.inventory = 0; });
  }
  assert.deepEqual(snipeTargets(records, weekendFlex).map(c => c.court+'@'+c.window[0]), ['B3@14:00','B3@10:00','B3@12:00','B3@16:00']);
  for (const c of records) for (const r of c.rowList) r.price++;
  assert.equal(snipeTargets(records, weekendFlex, 50000).length, 0);
});

function dualCandidate(): SnipeCandidate {
  const a = cand('B7'), b = cand('B4');
  return { ...a, court: 'B7/B4', cells: [...a.cells,...b.cells],
    card: { ...a.card!, originPrice: 50000, discountedPrice: 44000 } };
}

test('灵活双场发单前拒绝不同时段、重复编号、同场拼单、第三块、超单场原价和无双场授权', async () => {
  const bad = Array.from({length: 5}, dualCandidate);
  bad[0].cells[1].startTime = '21:00';
  bad[1].cells[1].reserveId = bad[1].cells[0].reserveId;
  bad[2].cells[1].court = 'B7';
  bad[3].cells.push(...cand('A7').cells);
  bad[4].cells[1].price++;
  bad[4].cells[0].price--;
  const { api, sent } = chainApi(['ok']);
  await fireChain(api, opts(bad, flexLimits));
  assert.equal(sent.length, 0);
  await fireChain(api, opts([dualCandidate()], { ...flexLimits, allowSingleFallback: false }));
  assert.equal(sent.length, 0);
});

test('灵活双场预售只剩一块时，卡付至多 220、原价至多 250，授权不足不发单', async () => {
  const expensive = cand('B7');
  expensive.card!.discountedPrice = 22001;
  const { api, sent } = chainApi(['ok']);
  const outcome = await fireChain(api, opts([expensive], flexLimits));
  assert.equal(outcome.kind, 'ordered');
  assert.equal(outcome.candidate.card, null);
  assert.equal(sent[0].payment, 25000);
  const blocked = chainApi(['ok']);
  await fireChain(blocked.api, opts([expensive], { ...flexLimits, allowFullPrice: false }));
  const tooHigh = cand('B4', false);
  tooHigh.cells[0].price++;
  await fireChain(blocked.api, opts([tooHigh], flexLimits));
  assert.equal(blocked.sent.length, 0);
  const exact = chainApi(['ok']);
  await fireChain(exact.api, opts([cand('B3')], flexLimits));
  assert.equal(exact.sent[0].payment, 22000);
});

test('灵活双场明确无货后先查新库存，响应未知立即停止，均不提交过期备选', async () => {
  const candidates = [dualCandidate(), cand('B5')];
  for (const [error, expected] of [[bizError('FAIL_BIZ_PIECE_INVENTORY_NONE'), 'exhausted'], [new Error('timeout'), 'unknown']] as const) {
    const {api, sent} = chainApi([error,'ok']);
    const result = await fireChain(api, opts(candidates, flexLimits));
    assert.equal(result.kind, expected);
    assert.equal(sent.length, 1);
  }
});

test('灵活双场同一窗口重复输入仍只有一组，缺页不能直接退回单块', () => {
  const records = weekendRecords(false);
  const plan = { ...weekendFlex, windows: [...weekendFlex.windows, ['14:00', '16:00'] as [string, string]] };
  assert.equal(snipeTargets(records, plan).length, 4);
  assert.equal(snipeTargets(records.slice(0, 1), plan).length, 0);
});

const orderedPlan: Plan = {
  courts: ['B7','B4','B3','B2'], windows: [['14:00','18:00'],['10:00','12:00'],['14:00','16:00']],
  courtsNeeded: 2, zoneFirst: true,
  choices: [
    { window:['14:00','18:00'], courts:['B7'] },
    { window:['14:00','18:00'], courts:['B4'] },
    { window:['10:00','12:00'], courts:['B4','B3'] },
    { window:['10:00','12:00'], courts:['B4','B2'] },
    { window:['10:00','12:00'], courts:['B3','B2'] },
    { window:['14:00','16:00'], courts:['B7'] },
  ],
};
const orderedLimits = { choices: orderedPlan.choices, maxPrice:50000, maxCardPayment:44000, allowFullPrice:true, refreshAfter:2 };

test('明确整单逐项报价，B7 四小时无货接 B4 四小时，回包未知不切下一个', async () => {
  const quotes: string[][] = [];
  const api = {
    matrixPrice: async () => ({ records: weekendRecords(false) }),
    optimumDiscount: async ({reserveItems,originalPrice}: {reserveItems:{reserveId:string}[];originalPrice:number}) => {
      quotes.push(reserveItems.map(item => item.reserveId));
      return { ...cand('B7').card!, originPrice:originalPrice, discountedPrice:originalPrice*0.88 };
    },
  } as unknown as Api;
  const candidates = await prearm(api, { ...DEFAULT_CONFIG, cardPay:true }, '2026-12-20', orderedPlan, () => {});
  assert.deepEqual(candidates.map(c => [c.court, c.window.join('-')]), [
    ['B7','14:00-18:00'], ['B4','14:00-18:00'], ['B4/B3','10:00-12:00'],
    ['B4/B2','10:00-12:00'], ['B3/B2','10:00-12:00'], ['B7','14:00-16:00'],
  ]);
  assert.deepEqual(quotes, [
    ['B7-14','B7-15','B7-16','B7-17'], ['B4-14','B4-15','B4-16','B4-17'],
    ['B4-10','B4-11','B3-10','B3-11'], ['B4-10','B4-11','B2-10','B2-11'],
    ['B3-10','B3-11','B2-10','B2-11'], ['B7-14','B7-15'],
  ]);
  const writer = chainApi([bizError('FAIL_BIZ_PIECE_INVENTORY_NONE'),'ok']);
  const result = await fireChain(writer.api, opts(candidates, orderedLimits));
  assert.equal(result.kind,'ordered');
  assert.equal(result.candidate.court,'B4');
  assert.deepEqual(writer.sent.map(d => d.payment),[44000,44000]);
  assert.deepEqual(JSON.parse(writer.sent[1].businessInfo as string).reserveIds,['B4-14','B4-15','B4-16','B4-17']);
  const unknown = chainApi([new Error('timeout'),'ok']);
  assert.equal((await fireChain(unknown.api,opts(candidates,orderedLimits))).kind,'unknown');
  assert.equal(unknown.sent.length,1);
});

test('明确整单发出前再次核对场号、组合、连续时长及授权限额，不自动拆单', async () => {
  const all = weekendRecords(false);
  const options = snipeTargets(all,weekend);
  const one = (court:string, start:string) => options.find(o=>o.court===court&&o.window[0]===start)!;
  const wrongSingle = { ...one('B4','14:00'), card:null };
  const wrongPair = { ...one('B4','14:00'), court:'B4/B7', cells:[...wrongSingle.cells,...one('B7','14:00').cells], card:null };
  const partial = { ...one('B7','14:00'), window: ['14:00','18:00'] as [string,string], card:null };
  const allowedPair = { ...one('B4','10:00'), court:'B4/B3',
    cells:[...one('B4','10:00').cells,...one('B3','10:00').cells], card:null };
  const duplicate = structuredClone(allowedPair);
  duplicate.cells[2].reserveId=duplicate.cells[0].reserveId;
  const writer = chainApi(['ok']);
  const result = await fireChain(writer.api, opts([wrongSingle,wrongPair,partial,duplicate,allowedPair], orderedLimits));
  assert.equal(result.kind,'ordered');
  assert.equal(result.candidate.court,'B4/B3');
  assert.equal(writer.sent.length,1);
  assert.equal(writer.sent[0].payment,50000);
  const blocked = chainApi(['ok']);
  await fireChain(blocked.api, opts([wrongSingle],{ ...orderedLimits, choices:[] }));
  assert.equal(blocked.sent.length,0);
  const capped = chainApi(['ok']);
  const fallback = { ...one('B7','14:00'),card:{...cand('B7').card!,discountedPrice:22001} };
  const single = await fireChain(capped.api,opts([fallback], orderedLimits));
  assert.equal(single.kind,'ordered');
  assert.equal(single.candidate.card,null);
  assert.equal(capped.sent[0].payment,25000);
});
