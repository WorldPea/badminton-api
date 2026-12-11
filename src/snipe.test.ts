import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Api, MatrixCourt, MatrixRow } from './api.ts';
import { estimateOffset, localNow, ServerClock } from './clock.ts';
import type { Transport } from './transport.ts';
import { LoginExpiredError, MtopError } from './mtop.ts';
import { classifyShot, fireChain, shotsText, snipeTargets, traceTime, type ChainOptions, type SnipeCandidate } from './snipe.ts';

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

test('fireChain：储值卡被拒就去掉折扣按原价再打', async () => {
  const { api, sent } = chainApi([bizError('FAIL_BIZ_DISCOUNT_INVALID::优惠不可用'), 'ok']);
  const r = await fireChain(api, opts([cand('B7')]));
  assert.equal(r.kind, 'ordered');
  assert.equal(sent[0].payment, 22000);
  assert.equal(sent[1].payment, 25000);
  assert.equal(r.kind === 'ordered' && r.candidate.card, null);
});

test('fireChain：打满发数就停', async () => {
  const notYet = bizError('FAIL_BIZ_NOT_ON_SALE::未开售');
  const { api, sent } = chainApi([notYet, notYet, notYet]);
  const r = await fireChain(api, opts([cand('B7')], { maxShots: 3 }));
  assert.equal(r.kind, 'exhausted');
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
