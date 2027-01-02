import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { orderTail, redact } from './core/diagnostics.ts';
import type { Api, MatrixCourt, OptimumDiscountResult, OrderInfo, RefundPreview } from './api.ts';
import type { AppConfig } from './config.ts';
import { LoginExpiredError, MtopError } from './mtop.ts';
import { buildOrderPayload, reserveItemsOf, type OrderPayload } from './orderPayload.ts';
import {
  choiceSelections, courtCandidates, flexSelections, isFlexPlan, select, selectionFromPlans, toMinutes,
  validChoiceSelection, validFlexSelection,
  type Cell, type Plan, type Selection,
} from './select.ts';
import { epochOf, maskMobile, money, sleep, watchAnchorMs } from './util.ts';

/** CLI 和本地服务共用的订场流程，避免两处实现漂移 */

/** 提前多久开始轮询：本机时钟慢一点也不会错过开售；开售前的请求只会返回未开售，顺带把连接建好 */
export const POLL_LEAD_MS = 1500;
/** 极速模式在开售前后这段窗口内收紧轮询间隔，之后自动回落避免持续高频触发限流 */
export const BURST_WINDOW_MS = 5_000;
export const BURST_INTERVAL_MS = 150;
/** 连续出错时的最长退避间隔；捡漏（jitter）模式下会放宽到不小于基础间隔，见 grab */
const MAX_BACKOFF_MS = 2000;

/** 校验时场次已被别人订走：可以回去重新选场 */
export class SlotTakenError extends Error {
  rejection?: 'locked' | 'taken';
}
/** 账户状态或优惠导致不能按本流程下单：重试没用 */
export class OrderRefusedError extends Error {}
/** 只有当前组合不满足卡价且尚未发单，可以继续检查同轮的其他候选。 */
class CardQuoteUnavailableError extends OrderRefusedError {}
class PreparedCardRejectedError extends Error {}
/** 建单请求已经发出但没拿到结果：服务端可能已经建好单，绝不能重试 */
export class OrderUnknownError extends Error {}
class CancelledError extends Error {}
class WindowExpiredError extends Error {}

export async function fetchMatrix(
  api: Api,
  config: AppConfig,
  date: string,
): Promise<MatrixCourt[]> {
  const data = await api.matrixPrice({
    stadiumId: config.stadiumId,
    propertyValueId: config.propertyValueId,
    date,
  });
  return data?.records ?? [];
}

/**
 * 矩阵分页只取目标场地：reserve.matrix.price 不支持按场地/时段筛，但分页按场地切、
 * 顺序固定（A1…A10,B1…B7,V1…V3，pageNo 从 0 开始）。整页约 114KB/972ms，
 * 只取覆盖目标场地的 1~2 页能明显减小响应、加快轮询。
 *
 * 纯函数：把目标场地序号排序后分成连续段；段数 > 2 时反复合并间隔最小的相邻两段，
 * 直到 ≤ 2 段；每段从 pageSize = 段长 开始递增，取第一个能整段覆盖的 (pageNo, pageSize)。
 */
export function pagePlan(positions: number[]): { pageNo: number; pageSize: number }[] {
  const sorted = [...new Set(positions)].sort((a, b) => a - b);
  if (!sorted.length) return [];

  const runs: { start: number; end: number }[] = [];
  for (const p of sorted) {
    const last = runs[runs.length - 1];
    if (last && p === last.end + 1) last.end = p;
    else runs.push({ start: p, end: p });
  }
  while (runs.length > 2) {
    let best = 0;
    let bestGap = Infinity;
    for (let i = 0; i + 1 < runs.length; i++) {
      const gap = runs[i + 1].start - runs[i].end - 1;
      if (gap < bestGap) {
        bestGap = gap;
        best = i;
      }
    }
    runs[best].end = runs[best + 1].end;
    runs.splice(best + 1, 1);
  }

  return runs.map(({ start, end }) => {
    for (let pageSize = end - start + 1; ; pageSize++) {
      const pageNo = Math.floor(start / pageSize);
      if (pageNo * pageSize + pageSize - 1 >= end) return { pageNo, pageSize };
    }
  });
}

/**
 * 按任务复用的矩阵读取器：备单或首轮取整页并记下场地名 → 序号索引，之后只取覆盖目标场地的
 * 1~2 个分页（2 段并发）。分页结果缺目标场地时本轮退回整页并重建索引。
 * 目标场地全都不在矩阵里时一直用整页。局限：分页模式下只看得到目标场地的数据，
 * 「本人已有订单」检测（stopIfOwnOrder）也只能覆盖目标场地。
 */
export function createMatrixFetcher(
  api: Api,
  config: AppConfig,
  date: string,
  courts: string[],
  log?: (text: string) => void,
  initialRecords?: MatrixCourt[],
  requireAll = false,
): () => Promise<MatrixCourt[]> {
  let index = new Map<string, number>();
  let pages: { pageNo: number; pageSize: number }[] | null = null;

  const buildIndex = (records: MatrixCourt[], strict: boolean) => {
    index = new Map(records.map((c, i) => [c.name, i]));
    const positions = courts
      .map((c) => index.get(c))
      .filter((p): p is number => p !== undefined);
    pages = positions.length && (!strict || positions.length === courts.length) ? pagePlan(positions) : null;
  };
  if (initialRecords) buildIndex(initialRecords, true);
  const full = async (): Promise<MatrixCourt[]> => {
    const records = await fetchMatrix(api, config, date);
    buildIndex(records, requireAll);
    return records;
  };

  return async () => {
    if (!pages) return full();
    const parts = await Promise.all(
      pages.map((p) =>
        api.matrixPrice({
          stadiumId: config.stadiumId,
          propertyValueId: config.propertyValueId,
          date,
          pageNo: p.pageNo,
          pageSize: p.pageSize,
        }),
      ),
    );
    const records = parts.flatMap((d) => d?.records ?? []);
    const names = new Set(records.map((c) => c.name));
    const missing = [...new Set(courts.filter((c) => index.has(c) && !names.has(c)))];
    if (missing.length) {
      log?.(`分页结果缺少目标场地 ${missing.join('/')}，本轮退回整页并重建索引`);
      return full();
    }
    return records;
  };
}

/** 网页与 CLI 共用登录账号标识，不能用下单预留手机号代替。 */
export async function bookingAccountKey(api: Api): Promise<string> {
  const { mobile } = await api.myInfo();
  if (!mobile) throw new OrderRefusedError('无法确认当前订场账号，请先核对登录态');
  return createHash('sha256').update(String(mobile)).digest('hex');
}

/** 当前登录账号的标识（打码手机号，如 186****1234）；查不到返回 undefined，不影响下单记录 */
export async function currentAccount(api: Api): Promise<string | undefined> {
  try {
    const { mobile } = await api.myInfo();
    return mobile ? maskMobile(mobile) : undefined;
  } catch {
    return undefined;
  }
}

export function pickSelection(records: MatrixCourt[], plan: Plan): Selection | null {
  return records.length ? select(records, plan) : null;
}

export type PlaceOrderOptions = {
  date: string;
  cells: Cell[];
  /** 仅在本次定时任务内传递，不能从展示缓存或任务文件恢复。 */
  preparedCards?: {
    stadiumId: number;
    propertyValueId: number;
    date: string;
    candidates: { cells: Cell[]; card: OptimumDiscountResult | null }[];
    onReuse?: () => void;
  };
  mobile: string;
  maxPrice?: number;
  maxCardPayment?: number;
  allowFullPrice?: boolean;
  onCreated?: (order: OrderInfo, payload: OrderPayload) => void;
  /** 账户有券时仍然按原价下单 */
  ignoreDiscounts?: boolean;
  /** 极速模式：跳过 3 项只读前置校验直接建单 */
  fast?: boolean;
  onStep?: (message: string) => void;
  /** 发建单请求之前的最后一刻调用；抛错就不发 */
  beforeCreate?: () => void;
  /** 建单返回即停止本笔预取，在支付前完成。 */
  afterCreate?: (slotRejected: boolean) => void;
};

export type PlacedOrder = {
  order: OrderInfo;
  payload: OrderPayload;
  cancelAt: number;
  persistenceError?: string;
  cardPay?: CardPayOutcome;
};

export type CardPayOutcome = {
  paid: boolean;
  unknown?: boolean;
  /** 折后应付（分） */
  payment: number;
  /** 支付后卡内余额（分） */
  balance?: number;
  error?: string;
};

function validCardQuote(quote: OptimumDiscountResult | null | undefined, total: number): quote is OptimumDiscountResult {
  const items = quote?.discountItems;
  return !!quote && Array.isArray(items) && items.length === 1 && items[0]?.discountType === 'CARDS' &&
    !!items[0].code && quote.originPrice === total && validPrice(quote.discountedPrice, total);
}

/**
 * 按小程序确认订单页的方式算储值卡折扣。只接受「恰好一张储值卡、没有别的优惠、原价与本地一致」的结果，
 * 其余情况返回 null，由调用方依据任务授权决定能否按原价建单。
 */
export async function cardDiscount(
  api: Api,
  config: AppConfig,
  cells: Cell[],
  date: string,
  step: (message: string) => void,
): Promise<OptimumDiscountResult | null> {
  if (!config.cardPay) return null;
  const total = cells.reduce((sum, c) => sum + c.price, 0);
  try {
    const r = await api.optimumDiscount({
      stadiumId: config.stadiumId,
      reserveItems: reserveItemsOf(cells, date),
      originalPrice: total,
    });
    const items = r?.discountItems ?? [];
    if (validCardQuote(r, total)) {
      step(`储值卡折后 ${money(r.discountedPrice)}（原价 ${money(total)}）`);
      return r;
    }
    step(
      items.length
        ? `储值卡或报价不符合条件（${items.map((i) => i.discountType).join('、')}）`
        : '账户没有可用储值卡',
    );
  } catch (error) {
    if (error instanceof LoginExpiredError) throw error;
    step(`储值卡优惠计算失败（${(error as Error).message}）`);
  }
  return null;
}

export const AMBIGUOUS_RET_RE = /FAIL_SYS_|TIMEOUT|TIME_OUT|UNKNOWN|LIMIT_FLOW|TRAFFIC/i;

export function validPrice(value: number, max: number): boolean {
  return Number.isSafeInteger(value) && Number.isSafeInteger(max) && value > 0 && value <= max;
}

/** 同一场四小时和两场各两小时都使用整单上限，仅订两小时的一块场时减半。 */
export function limitsForSelection(maxPrice: number, maxCardPayment: number | undefined, units: number) {
  const cap = (value: number) => {
    if (!Number.isSafeInteger(value) || value <= 0 || (units !== 1 && units !== 2)) return 0;
    return units === 1 ? Math.floor(value / 2) : value;
  };
  const original = cap(maxPrice);
  return { maxPrice: original, maxCardPayment: Math.min(original, cap(maxCardPayment ?? 0)) };
}

/** 只有明确的场次拒单才可重选，不能仅凭文案里的「库存」等字样判断。 */
export function slotRejection(error: unknown): 'taken' | 'locked' | undefined {
  if (!(error instanceof MtopError) || error.ret.length !== 1) return;
  const ret = error.ret[0];
  if (typeof ret !== 'string' || AMBIGUOUS_RET_RE.test(ret)) return;
  const code = ret.split('::', 1)[0];
  if (code === 'FAIL_BIZ_PIECE_INVENTORY_NONE' || ret === 'FAIL_BIZ_RESERVE::该场次已被预订') return 'taken';
  if (code === 'FAIL_BIZ_PIECE_USER_RESERVE_LOCK_FAILED' || code === 'FAIL_BIZ_PIECE_LOCKED') return 'locked';
}

function classifyCreateError(error: unknown, reusedCard: boolean): Error {
  if (error instanceof LoginExpiredError) return error;
  const rejection = slotRejection(error);
  if (rejection) {
    const failure = new SlotTakenError(rejection === 'locked' ? '本次建单锁定失败' : '建单时场已被抢走');
    failure.rejection = rejection;
    return failure;
  }
  if (error instanceof MtopError && error.ret.length === 1 && typeof error.ret[0] === 'string') {
    const ret = error.ret[0];
    if (reusedCard && !AMBIGUOUS_RET_RE.test(ret) && /^FAIL_BIZ_DISCOUNT_INVALID(::|$)/.test(ret)) {
      return new PreparedCardRejectedError('备单卡价已失效');
    }
    if (!AMBIGUOUS_RET_RE.test(ret) && /^FAIL_BIZ_LIMIT(::|$)/.test(ret)) {
      return new OrderRefusedError(`建单被服务端拒绝（${ret}）`);
    }
  }
  return new OrderUnknownError(
    `建单请求已发出但没拿到结果（${(error as Error)?.message ?? '响应异常'}），服务端可能已经建单，请到小程序「我的 → 场馆订单」核对`,
    { cause: error },
  );
}

function recordOutcome(step: (message: string) => void, message: string): void {
  try {
    step(message);
  } catch {
    // 请求已完成，日志故障不能触发重试或把成功改为失败。
    console.error('订单结果日志写入失败');
  }
}

export async function placeOrder(
  api: Api,
  config: AppConfig,
  options: PlaceOrderOptions,
): Promise<PlacedOrder> {
  const step = options.onStep ?? (() => {});
  const { cells, date, mobile } = options;
  const fast = Boolean(options.fast);
  const maxPrice = options.maxPrice ?? config.maxPrice;
  const maxCardPayment = options.maxCardPayment ?? maxPrice;
  const localOriginPrice = cells.reduce((sum, c) => sum + c.price, 0);
  if (!validPrice(localOriginPrice, maxPrice) || cells.some((cell) => !validPrice(cell.price, maxPrice))) {
    throw new OrderRefusedError('场次原价无效或超过上限，未建单');
  }

  let card: OptimumDiscountResult | null = null;
  let reusedCard = false;
  if (fast) {
    const prepared = options.preparedCards;
    if (config.cardPay && prepared && prepared.date === date && prepared.stadiumId === config.stadiumId &&
        prepared.propertyValueId === config.propertyValueId) {
      const cached = prepared.candidates.find(c => isDeepStrictEqual(c.cells, cells))?.card;
      if (validCardQuote(cached, localOriginPrice) && validPrice(cached.discountedPrice, maxCardPayment)) {
        card = cached;
        reusedCard = true;
        prepared.onReuse?.();
        step(`极速模式：复用备单卡价 ${money(card.discountedPrice)}`);
      }
    }
    if (!card) {
      step('极速模式：跳过前置校验，直接建单');
      card = await cardDiscount(api, config, cells, date, step);
    }
  } else {
    const skus = [...new Set(cells.map((c) => c.sku))];

    // 三项只读前置校验互不依赖，并发发出省掉两次串行网络往返
    const [check, condition, initialDiscounts, cardResult] = await Promise.all([
      api.checkSelectedPiece({
        stadiumId: config.stadiumId,
        reserveItems: cells.map((c) => ({
          reserveId: c.reserveId,
          commoditySkuId: c.sku,
          pieceId: c.pieceId,
          reservePrice: c.price,
        })),
      }),
      api.conditionCheck({ commoditySkuIds: skus }),
      api.totalDiscountItems({
        stadiumId: config.stadiumId,
        commoditySkuIds: skus,
        originalPrice: localOriginPrice,
      }),
      cardDiscount(api, config, cells, date, step),
    ]);
    card = cardResult;

    if (!check.canReserve) throw new SlotTakenError(`场次校验没通过：${check.message ?? '可能刚被订走'}`);
    if (!condition.isPass) {
      throw new OrderRefusedError(
        `下单前置校验没通过：${condition.notPassMsg ?? condition.notPassCode ?? '未知原因'}`,
      );
    }
    if (!validPrice(check.orderPrice.originPrice, maxPrice)) {
      throw new OrderRefusedError('服务端原价无效或超过上限，未建单');
    }

    let discounts = initialDiscounts;
    if (!options.ignoreDiscounts && check.orderPrice.originPrice !== localOriginPrice) {
      discounts = await api.totalDiscountItems({
        stadiumId: config.stadiumId,
        commoditySkuIds: skus,
        originalPrice: check.orderPrice.originPrice,
      });
    }
    // 走储值卡时只用 optimumDiscount 选出的那张卡，账户里别的优惠不会被带上
    if ((discounts.discountItems ?? []).length > 0 && !options.ignoreDiscounts && !card && options.allowFullPrice === undefined) {
      throw new OrderRefusedError('账户有可用优惠，本流程不会自动选券；要按原价下单请显式忽略优惠');
    }
    if (check.orderPrice.originPrice !== localOriginPrice) {
      throw new OrderRefusedError('服务端原价与选场时不同，请重新确认价格');
    }
    step(`前置校验通过（服务端计价 ${money(check.orderPrice.discountedPrice)}）`);
  }

  if (card && !validPrice(card.discountedPrice, maxCardPayment)) card = null;
  if (!card && options.allowFullPrice === false) {
    throw new CardQuoteUnavailableError('没有符合支付上限的储值卡报价，未授权原价建单');
  }
  const payload = buildOrderPayload({
    stadiumId: config.stadiumId,
    date,
    contactMobile: mobile,
    cells,
    discountItems: card?.discountItems,
    payment: card?.discountedPrice,
  });

  options.beforeCreate?.();
  let result;
  let slotRejected = false;
  try {
    result = await api.createOrder({ data: payload.data, sign: payload.sign });
  } catch (error) {
    const failure = classifyCreateError(error, reusedCard);
    slotRejected = failure instanceof SlotTakenError;
    throw failure;
  } finally {
    try { options.afterCreate?.(slotRejected); } catch { /* 预取异常不能覆盖建单结果 */ }
  }
  const order = result?.order;
  if (typeof order?.orderId !== 'string' || !order.orderId.trim()) {
    throw new OrderUnknownError('建单结果未知，返回缺少订单号，请到小程序核对');
  }
  const placed: PlacedOrder = {
    order,
    payload,
    cancelAt: order.orderCancelTime || payload.timestamp + 15 * 60_000,
  };
  try {
    options.onCreated?.(order, payload);
  } catch (error) {
    placed.persistenceError = (error as Error)?.message || '订单记录未能保存';
    return placed;
  }
  recordOutcome(step, `建单成功 ${orderTail(order.orderId)}（${order.status} ${money(order.price)}）`);
  if (card) placed.cardPay = await payByCard(api, order, card, step, maxCardPayment);
  return placed;
}

/** 未确认付款状态时提示核对原订单，避免把响应丢失误报为未付款。 */
export function paymentNote(placed: PlacedOrder, deadline: string): string {
  const c = placed.cardPay;
  if (placed.persistenceError) return '订单已创建但保存失败，已停止自动付款，请到小程序核对原单';
  if (c?.unknown) return '储值卡支付结果待核对，请先在小程序核对原单，切勿重复付款';
  if (c?.paid) return `已用储值卡支付 ${money(c.payment)}${c.balance === undefined ? '' : `，余额 ${money(c.balance)}`}`;
  if (placed.order.status === 'PAID') return '订单已支付';
  if (placed.order.status !== 'UNPAID') return '请先在小程序核对原订单状态';
  if (c) return `储值卡支付失败（${c.error}），请在 ${deadline} 前到小程序手动支付`;
  return `请在 ${deadline} 前到小程序支付，超时自动取消`;
}

/** 先核对完整订单号，再使用状态或更新本地记录。不能转数字或只比较尾号。 */
export async function queryVerifiedOrder(api: Api, orderId: string) {
  if (typeof orderId !== 'string' || !orderId || orderId.trim() !== orderId) throw new Error('订单号无效，请核对原订单');
  const result = await api.orderById(orderId);
  if (result?.order?.orderId !== orderId) throw new Error('查到的订单号与请求不符，请核对原订单');
  return result;
}

export class RefundUnconfirmedError extends Error {}

/** 只提交一次。退款回执可能乱序，必须和提交前最后核对的每笔子单、金额对应。 */
export async function submitRefund(api: Api, orderId: string, items: RefundPreview[],
  confirmed: Pick<RefundPreview, 'subOrderId' | 'refundMoney'>[]) {
  const validId = (id: unknown) => typeof id === 'number' ? Number.isSafeInteger(id) && id > 0
    : typeof id === 'string' && !!id.trim() && !/^(?:-\d+|0+)$/.test(id.trim());
  const expected = new Map(items.map(item => [String(item.subOrderId), item.refundMoney]));
  if (!items.length || expected.size !== items.length ||
      items.some(item => !validId(item.subOrderId) || !Number.isSafeInteger(item.refundMoney) || item.refundMoney < 0)) {
    throw new Error('退款场次或金额无效，未申请退款，请重新核对');
  }

  if (confirmed.length !== expected.size || new Set(confirmed.map(i => i.subOrderId)).size !== expected.size ||
      confirmed.some(i => !expected.has(i.subOrderId) || expected.get(i.subOrderId) !== i.refundMoney)) {
    throw new Error('可退场次或金额已变化，未申请退款，请重新核对');
  }

  const verify = '请先到小程序核对每笔退款状态，不要重复提交';
  const unknown = '退款申请已发出，但没有确认全部受理。' + verify;
  const results = await api.startRefund({ orderId, subOrderIds: items.map(item => item.subOrderId) }).catch(error => {
    if (error instanceof LoginExpiredError) throw error;
    throw new RefundUnconfirmedError(unknown, { cause: error });
  });
  if (!Array.isArray(results)) throw new RefundUnconfirmedError(unknown);
  for (const receipt of results) {
    if (!validId(receipt?.subOrderId)) throw new RefundUnconfirmedError(unknown);
    const id = String(receipt.subOrderId);
    if (!expected.has(id)) throw new RefundUnconfirmedError(unknown);
    if (receipt.status === 'FAILED' || receipt.status === 'FAIL') throw new RefundUnconfirmedError('有子单退款失败。' + verify);
    if (!validId(receipt.refundId) || receipt.amount !== expected.get(id) ||
        (receipt.status !== 'PROCESSING' && receipt.status !== 'SUCCESS') ||
        (receipt.failureMessage != null && receipt.failureMessage !== '')) throw new RefundUnconfirmedError(unknown);
    expected.delete(id);
  }
  if (expected.size) throw new RefundUnconfirmedError(unknown);
  return results;
}

/** 捡漏低频阶段的间隔 */
export const WATCH_SLOW_INTERVAL_MS = 60_000;

/**
 * 捡漏高峰从哪一刻开始：退场集中在全额退款线（开场前 24 小时）之前，
 * 取最早那个窗口的退款线再往前 12 小时；之前低频轮询。
 */
export function watchHotFrom(date: string, plan: Plan, tzOffset: string): number {
  const earliest = Math.min(...plan.windows.map(([start]) => epochOf(date, start, tzOffset)));
  return earliest - 36 * 3600_000;
}

/** 通知只显示订单尾号。 */
export function orderNotice(
  date: string,
  selection: Selection,
  placed: PlacedOrder,
  deadline: string,
): { title: string; text: string } {
  const week = '日一二三四五六'[new Date(`${date}T00:00:00Z`).getUTCDay()];
  const courts = selection.plans.map((p) => p.court).join('、');
  return {
    title: placed.cardPay?.paid ? '抢到并已付款' : '建单成功',
    text: redact(`${date.slice(5)} 周${week} ${selection.window.join('-')} · ${courts}｜${paymentNote(placed, deadline)}｜订单 ${orderTail(placed.order.orderId)}`),
  };
}

/** 只对已验证的待付单扣卡一次，结果不明时保留原单待核对。 */
export async function payByCard(
  api: Api,
  order: OrderInfo,
  card: OptimumDiscountResult,
  step: (message: string) => void,
  maxCardPayment: number = card.originPrice,
): Promise<CardPayOutcome> {
  const payment = card.discountedPrice;
  const uncertain = (error: string): CardPayOutcome => {
    recordOutcome(step, `储值卡支付待核对（${error}），请先查原单，切勿重复付款`);
    return { paid: false, unknown: true, payment, error };
  };
  // 未支付订单的 price 可能仍为原价，payment 此时是已支付金额（通常为 0）。
  if (!order.orderId || !order.companyId || order.status !== 'UNPAID') return uncertain('订单信息或状态异常');
  if (!validPrice(payment, maxCardPayment) || !validPrice(payment, card.originPrice) ||
      (order.price !== card.originPrice && order.price !== payment) ||
      (order.payment != null && order.payment !== 0 && order.payment !== payment)) {
    return uncertain('订单金额与报价或授权不符，未发起支付');
  }
  try {
    const r = await api.startCardPay({
      orderId: order.orderId,
      franchiseCompanyId: order.companyId,
      selectedDiscountItems: card.discountItems,
      cardId: card.discountItems[0].code,
    });
    if (r?.status !== 'PAID') return uncertain(`支付返回状态 ${r?.status ?? '空'}`);
    const balance = r.cardShowInfo?.balance ?? undefined;
    recordOutcome(step, `储值卡已支付 ${money(r.payment ?? payment)}${balance === undefined ? '' : `，余额 ${money(balance)}`}`);
    return { paid: true, payment: r.payment ?? payment, balance };
  } catch (error) {
    const message = (error as Error)?.message || '支付响应异常';
    if (!(error instanceof MtopError) || error.ret.length !== 1 || !/^FAIL_BIZ_\w+::余额不足$/.test(error.ret[0]) ||
        AMBIGUOUS_RET_RE.test(error.ret[0])) return uncertain(message);
    recordOutcome(step, `储值卡支付失败（${message}），请在小程序核对待支付订单`);
    return { paid: false, payment, error: message };
  }
}

export type GrabMiss = { records: MatrixCourt[]; plan: Plan } | { error: unknown };

export type GrabOptions = {
  date: string;
  plan: Plan;
  /** 轮询到这个时刻为止（毫秒） */
  deadline: number;
  /** CLI --now 只做一次，允许不设置等待时间。 */
  singleAttempt?: boolean;
  /** 开售前的整页只可用于规划分页，不能作为现在的库存。 */
  initialRecords?: MatrixCourt[];
  /** 准点阶段移交的首轮库存，读取时校验时效，未命中立即查询。 */
  firstInventory?: (config: AppConfig) => MatrixCourt[] | undefined;
  /** 轮询建单结束后收尾。仅明确场次拒单时允许立即重选。 */
  afterCreate?: (rejected?: Selection) => GrabOptions['firstInventory'];
  preparedCards?: PlaceOrderOptions['preparedCards'];
  intervalMs: number;
  maxPrice: number;
  maxCardPayment?: number;
  allowFullPrice?: boolean;
  onCreated?: PlaceOrderOptions['onCreated'];
  /** false = 只探路，命中后不下单 */
  confirm: boolean;
  mobile: string;
  ignoreDiscounts?: boolean;
  /** 极速模式：跳过前置校验，并在 burstUntil 前用更高频轮询 */
  fast?: boolean;
  /** 极速突发轮询截止时刻（毫秒）；过期后回落到 intervalMs */
  burstUntil?: number;
  /** 捡漏：目标场地 × 目标窗口上已有本人订单（curUserOrder 为真值）就停 */
  stopIfOwnOrder?: boolean;
  /** 捡漏：每轮选场前剔除开始时刻已过的窗口；全部剔除完返回 all-started */
  pruneStarted?: boolean;
  /** 配合 pruneStarted：窗口在开场前这么多毫秒就剔除（如 24 小时 = 各时段停在自己的全额退款线） */
  pruneBeforeStartMs?: number;
  /** 配合 pruneBeforeStartMs：从时段最后 1 小时的开场往前算（周六日），否则从时段开场算 */
  pruneFromLastHour?: boolean;
  /** 捡漏：轮询间隔加 ±30% 抖动，出错退避上限放宽到不小于基础间隔 */
  jitter?: boolean;
  /** 捡漏：这个时刻之前用 slowIntervalMs 低频轮询（离退场高峰还远，省请求防限流） */
  slowUntil?: number;
  slowIntervalMs?: number;
  /** 注入随机数（单测用），缺省 Math.random */
  random?: () => number;
  /** 注入时钟（单测用），缺省 Date.now */
  now?: () => number;
  log: (text: string) => void;
  /** 每轮开始前、发建单请求前检查；返回 false 就停 */
  isAlive?: () => boolean;
  /** 发建单请求前一刻调用，用来落盘「建单中」 */
  beforeCreate?: () => void;
  /** 确认没有建单、即将回到下一轮重选时调用（用来清除 creatingAt） */
  onSlotTaken?: () => void;
  onHit?: (selection: Selection, attempts: number) => void;
  onPolled?: (attempts: number, ms: number) => void;
  /** 仅供本地收尾归因。未命中与读取失败都可能以超时结束，不能用同一条结果推断库存。 */
  onMiss?: (miss: GrabMiss) => void;
};

export type GrabResult =
  | { kind: 'not-on-sale' | 'not-enough' | 'cancelled' | 'already-booked' | 'all-started'; attempts: number }
  | { kind: 'over-price' | 'dry-run'; attempts: number; selection: Selection }
  | { kind: 'ordered'; attempts: number; selection: Selection; placed: PlacedOrder };

function roundSelections(records: MatrixCourt[], plan: Plan, o: GrabOptions): Selection[] {
  if (plan.choices !== undefined) return choiceSelections(records, plan, o.maxPrice);
  if (isFlexPlan(plan)) {
    const choices = flexSelections(records, plan, o.maxPrice);
    // 只有前面所有双场都因无合格卡价而未发单，才会在同轮尝试单场。
    if (o.confirm && o.allowFullPrice === false && choices[0]?.plans.length === 2) {
      for (const { court, cells, window } of courtCandidates(records, { ...plan, courtsNeeded: 1 })) {
        const single = selectionFromPlans(window, [{ court, cells }]);
        if (validFlexSelection(single, o.maxPrice)) choices.push(single);
      }
    }
    return choices;
  }
  if (plan.zoneFirst && plan.courtsNeeded === 1 && o.confirm && o.allowFullPrice === false) {
    const choices: Selection[] = [];
    for (const { court, cells, window } of courtCandidates(records, plan)) {
      const totalPrice = cells.reduce((sum, c) => sum + c.price, 0);
      if (validPrice(totalPrice, o.maxPrice)) choices.push(selectionFromPlans(window, [{ court, cells }]));
    }
    if (choices.length) return choices;
  }
  const first = pickSelection(records, plan);
  if (!first) return [];
  if (first.totalPrice > o.maxPrice && (plan.zoneFirst || plan.windows.length > 1) && plan.courtsNeeded === 1) {
    return [select(records, plan, o.maxPrice) ?? first];
  }
  return [first];
}

/**
 * 抢场主循环：轮询矩阵 → 选场 → 校验 → 建单。
 * - 查询出错（超时、限流、非 JSON）退避后继续，登录态失效立刻抛出；
 * - 校验时场被抢走，回去重新选场；
 * - 建单请求发出后仅明确的场次拒单允许重选，结果未知则终止。
 */
export async function grab(api: Api, config: AppConfig, o: GrabOptions): Promise<GrabResult> {
  const alive = o.isAlive ?? (() => true);
  const now = o.now ?? Date.now;
  const random = o.random ?? Math.random;
  const requireAll = o.plan.zoneFirst || !!o.plan.choices;
  const fetchRecords = createMatrixFetcher(api, config, o.date, o.plan.courts, o.log, o.initialRecords, requireAll);
  let preparedCards = o.preparedCards;
  let takeInventory = o.firstInventory;
  let attempts = 0;
  let errors = 0;
  let onSale = false;
  let ownOrderLogged = false;
  // 仅在轮询结束时复核最后一次未命中的库存完整性，不占用下一次选场的时间。
  let lastEmpty: GrabMiss | undefined;
  const observeMiss = (miss: GrabMiss) => {
    try { o.onMiss?.(miss); } catch { /* 观测失败不能影响轮询或重试。 */ }
  };
  const timeout = (): GrabResult => {
    if (lastEmpty) observeMiss(lastEmpty);
    return { kind: onSale ? 'not-enough' : 'not-on-sale', attempts };
  };
  const expired = () => !o.singleAttempt && !(now() < o.deadline);
  const windowOpen = ([start, end]: [string, string]) => {
    if (!o.pruneStarted) return true;
    const tz = config.release.tzOffset;
    const startAt = epochOf(o.date, start, tz);
    const anchor = watchAnchorMs(startAt, epochOf(o.date, end, tz), Boolean(o.pruneFromLastHour));
    return now() < Math.min(startAt, anchor - (o.pruneBeforeStartMs ?? 0));
  };

  poll: for (;;) {
    if (!alive()) return { kind: 'cancelled', attempts };
    if (expired() || (o.singleAttempt && attempts > 0)) return timeout();
    attempts += 1;

    // 捡漏：已经开打的时段不再订
    if (!o.plan.windows.some(windowOpen)) return { kind: 'all-started', attempts };

    let selections: Selection[] = [];
    try {
      const started = now();
      const take = takeInventory;
      takeInventory = undefined;
      const prefetched = take?.(config);
      const records = prefetched ?? await fetchRecords();
      if (!alive()) return { kind: 'cancelled', attempts };
      o.onPolled?.(attempts, now() - started);
      onSale = records.some((c) => c.rowList.some((r) => r.inSell === 'AVALIABLE_FOR_SALE'));
      if (expired()) return timeout();
      const plan = o.pruneStarted ? { ...o.plan, windows: o.plan.windows.filter(windowOpen) } : o.plan;
      if (!plan.windows.length) return { kind: 'all-started', attempts };
      if (o.stopIfOwnOrder) {
        const targets = new Set(plan.courts);
        let ownHit = false;
        for (const court of records) {
          if (!requireAll && !targets.has(court.name)) continue;
          for (const row of court.rowList) {
            if (!row.curUserOrder) continue;
            if (!ownOrderLogged) {
              ownOrderLogged = true;
              o.log('首次看到本人订单，核对是否与目标时段重叠');
            }
            const s = toMinutes(row.startTime);
            const e = toMinutes(row.endTime);
            const targetWindows = requireAll ? o.plan.windows : plan.windows;
            if (targetWindows.some(([ws, we]) => s < toMinutes(we) && e > toMinutes(ws))) {
              ownHit = true;
              break;
            }
          }
          if (ownHit) break;
        }
        if (ownHit) return { kind: 'already-booked', attempts };
      }
      if (requireAll && plan.courts.some(name => !records.some(c => c.name === name))) {
        throw new Error('目标场地数据不完整，待重新查询');
      }
      selections = roundSelections(records, plan, o);
      if (o.onMiss) lastEmpty = !selections.length ? { records, plan } : undefined;
      errors = 0;
    } catch (error) {
      if (error instanceof LoginExpiredError) throw error;
      lastEmpty = undefined;
      if (o.onMiss) observeMiss({ error });
      errors += 1;
      if (errors === 1 || errors % 10 === 0) {
        o.log(`第 ${attempts} 次查询出错（连续 ${errors} 次）：${(error as Error).message}`);
      }
    }

    for (const selection of selections) {
      if (!alive()) return { kind: 'cancelled', attempts };
      if (expired() || !windowOpen(selection.window)) continue poll;
      const limits = o.plan.choices || isFlexPlan(o.plan)
        ? limitsForSelection(o.maxPrice, o.maxCardPayment, selection.hours / 2)
        : o;
      o.onHit?.(selection, attempts);
      if (!validPrice(selection.totalPrice, limits.maxPrice)) return { kind: 'over-price', attempts, selection };
      if (o.confirm !== true) return { kind: 'dry-run', attempts, selection };
      if (!alive()) return { kind: 'cancelled', attempts };
      const { window } = selection;
      try {
        const placed = await placeOrder(api, config, {
          date: o.date,
          cells: selection.plans.flatMap((p) => p.cells),
          preparedCards,
          mobile: o.mobile,
          maxPrice: limits.maxPrice,
          maxCardPayment: limits.maxCardPayment,
          allowFullPrice: o.allowFullPrice,
          onCreated: o.onCreated,
          ignoreDiscounts: o.ignoreDiscounts,
          fast: o.fast,
          onStep: o.log,
          afterCreate: rejected => {
            takeInventory = o.afterCreate?.(rejected ? selection : undefined);
          },
          beforeCreate: () => {
            if (!alive()) throw new CancelledError();
            if (expired() || !windowOpen(window)) throw new WindowExpiredError();
            if (o.plan.choices && !validChoiceSelection(selection, o.plan.choices, o.maxPrice)) {
              throw new OrderRefusedError('场次或金额不符合指定组合，未建单');
            }
            if (isFlexPlan(o.plan) && !validFlexSelection(selection, o.maxPrice)) {
              throw new OrderRefusedError('双场预约的场次或金额异常，未建单');
            }
            try {
              o.beforeCreate?.();
            } catch (error) {
              if (error instanceof OrderRefusedError || error instanceof OrderUnknownError) throw error;
              throw new OrderRefusedError(`建单前保护失败，未提交：${(error as Error)?.message}`, { cause: error });
            }
            if (o.beforeCreate && (!alive() || expired() || !windowOpen(window))) {
              o.onSlotTaken?.();
              throw new WindowExpiredError();
            }
          },
        });
        return { kind: 'ordered', attempts, selection, placed };
      } catch (error) {
        if (error instanceof CancelledError) return { kind: 'cancelled', attempts };
        if (error instanceof WindowExpiredError) continue poll;
        if (o.onMiss) observeMiss({ error });
        if (error instanceof CardQuoteUnavailableError && selection !== selections.at(-1)) continue;
        if (
          error instanceof LoginExpiredError ||
          error instanceof OrderRefusedError ||
          error instanceof OrderUnknownError
        ) {
          throw error;
        }
        if (error instanceof SlotTakenError || error instanceof PreparedCardRejectedError) {
          if (error instanceof PreparedCardRejectedError) preparedCards = undefined;
          o.onSlotTaken?.();
          o.log(`${error.message}，重新选场`);
          if (error instanceof SlotTakenError && takeInventory) continue poll;
        } else {
          errors += 1;
          o.log(`建单前的校验出错：${(error as Error).message}，重试`);
        }
        break;
      }
    }

    if (o.singleAttempt || expired()) return timeout();
    if (attempts % 20 === 0 && errors === 0) {
      const pending = o.plan.choices || isFlexPlan(o.plan) ? '暂无符合条件的场地' : `还没凑够 ${o.plan.courtsNeeded} 块场`;
      o.log(`第 ${attempts} 次轮询，${pending}`);
    }
    const baseInterval =
      o.fast && o.burstUntil && now() < o.burstUntil
        ? Math.min(o.intervalMs, BURST_INTERVAL_MS)
        : o.slowUntil && o.slowIntervalMs && now() < o.slowUntil
          ? Math.max(o.intervalMs, o.slowIntervalMs)
          : o.intervalMs;
    if (errors) {
      // 捡漏基础间隔（默认 10s）比 MAX_BACKOFF_MS 大，退避上限放宽到不小于基础间隔
      const cap = o.jitter ? Math.max(MAX_BACKOFF_MS, baseInterval) : MAX_BACKOFF_MS;
      await sleep(Math.min(baseInterval * 2 ** errors, cap, o.deadline - now()));
    } else {
      await sleep(Math.min(o.jitter ? baseInterval * (0.7 + 0.6 * random()) : baseInterval, o.deadline - now()));
    }
  }
}
