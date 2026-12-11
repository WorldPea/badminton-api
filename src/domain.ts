import type { Api, MatrixCourt, OptimumDiscountResult, OrderInfo } from './api.ts';
import type { AppConfig } from './config.ts';
import { LoginExpiredError, MtopError } from './mtop.ts';
import { buildOrderPayload, reserveItemsOf, type OrderPayload } from './orderPayload.ts';
import { select, toMinutes, type Cell, type Plan, type Selection } from './select.ts';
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
export class SlotTakenError extends Error {}
/** 账户状态或优惠导致不能按本流程下单：重试没用 */
export class OrderRefusedError extends Error {}
/** 建单请求已经发出但没拿到结果：服务端可能已经建好单，绝不能重试 */
export class OrderUnknownError extends Error {}
class CancelledError extends Error {}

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
 * 按任务复用的矩阵读取器：首轮取整页并记下场地名 → 序号索引，之后只取覆盖目标场地的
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
): () => Promise<MatrixCourt[]> {
  let index: Map<string, number> | null = null;
  let pages: { pageNo: number; pageSize: number }[] | null = null;

  const full = async (): Promise<MatrixCourt[]> => {
    const records = await fetchMatrix(api, config, date);
    index = new Map(records.map((c, i) => [c.name, i]));
    const positions = courts
      .map((c) => index!.get(c))
      .filter((p): p is number => p !== undefined);
    pages = positions.length ? pagePlan(positions) : null;
    return records;
  };

  return async () => {
    if (!index || !pages) return full();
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
    const missing = [...new Set(courts.filter((c) => index!.has(c) && !names.has(c)))];
    if (missing.length) {
      log?.(`分页结果缺少目标场地 ${missing.join('/')}，本轮退回整页并重建索引`);
      return full();
    }
    return records;
  };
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
  mobile: string;
  /** 账户有券时仍然按原价下单 */
  ignoreDiscounts?: boolean;
  /** 极速模式：跳过 3 项只读前置校验直接建单 */
  fast?: boolean;
  onStep?: (message: string) => void;
  /** 发建单请求之前的最后一刻调用；抛错就不发 */
  beforeCreate?: () => void;
};

export type PlacedOrder = {
  order: OrderInfo;
  payload: OrderPayload;
  cancelAt: number;
  /** 走了储值卡才有：paid=false 时订单仍是待支付，需在 cancelAt 前手动付款 */
  cardPay?: CardPayOutcome;
};

export type CardPayOutcome = {
  paid: boolean;
  /** 折后应付（分） */
  payment: number;
  /** 支付后卡内余额（分） */
  balance?: number;
  error?: string;
};

/**
 * 按小程序确认订单页的方式算储值卡折扣。只接受「恰好一张储值卡、没有别的优惠、原价与本地一致」的结果，
 * 其余情况（无卡、券、计价不一致、接口报错）一律返回 null，退回原价建单。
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
    const card = items[0];
    if (
      items.length === 1 &&
      card.discountType === 'CARDS' &&
      card.code &&
      r.originPrice === total &&
      r.discountedPrice > 0 &&
      r.discountedPrice <= total
    ) {
      step(`储值卡「${card.name ?? card.code}」折后 ${money(r.discountedPrice)}（原价 ${money(total)}）`);
      return r;
    }
    step(
      items.length
        ? `优惠计算结果不是单张储值卡（${items.map((i) => i.discountType).join('、')}），按原价建单`
        : '账户没有可用储值卡，按原价建单',
    );
  } catch (error) {
    if (error instanceof LoginExpiredError) throw error;
    step(`储值卡优惠计算失败（${(error as Error).message}），按原价建单`);
  }
  return null;
}

export const SLOT_TAKEN_RE = /已被|已订|已占|库存|不可订|售罄|锁定|无场|occupied|sold|stock|inventory/i;
export const AMBIGUOUS_RET_RE = /FAIL_SYS_|TIMEOUT|TIME_OUT|UNKNOWN|LIMIT_FLOW|TRAFFIC/i;

/**
 * 区分 createOrder 的报错：
 * - 系统/网络/超时类错误一律按 OrderUnknownError 处理，绝不重试（防止重复建单）；
 * - 极速模式下，仅当服务端明确返回业务拒单（非 FAIL_SYS_）时才按槽位被抢重选或直接拒单终止。
 */
function classifyCreateError(error: unknown, fast: boolean): Error {
  if (error instanceof LoginExpiredError) return error;
  if (fast && error instanceof MtopError && error.ret.length > 0) {
    const joined = error.ret.join(',');
    if (!AMBIGUOUS_RET_RE.test(joined)) {
      if (SLOT_TAKEN_RE.test(joined)) {
        return new SlotTakenError(`建单时场已被抢走（${joined}）`);
      }
      if (/FAIL_BIZ_/i.test(joined)) {
        return new OrderRefusedError(`建单被服务端拒绝（${joined}）`);
      }
    }
  }
  return new OrderUnknownError(
    `建单请求已发出但没拿到结果（${(error as Error).message}），服务端可能已经建单，请到小程序「我的 → 场馆订单」核对`,
    { cause: error },
  );
}

export async function placeOrder(
  api: Api,
  config: AppConfig,
  options: PlaceOrderOptions,
): Promise<PlacedOrder> {
  const step = options.onStep ?? (() => {});
  const { cells, date, mobile } = options;
  const fast = Boolean(options.fast);

  let card: OptimumDiscountResult | null = null;
  if (fast) {
    step('极速模式：跳过前置校验，直接建单');
    card = await cardDiscount(api, config, cells, date, step);
  } else {
    const skus = [...new Set(cells.map((c) => c.sku))];
    const localOriginPrice = cells.reduce((sum, c) => sum + c.price, 0);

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

    let discounts = initialDiscounts;
    if (!options.ignoreDiscounts && check.orderPrice.originPrice !== localOriginPrice) {
      discounts = await api.totalDiscountItems({
        stadiumId: config.stadiumId,
        commoditySkuIds: skus,
        originalPrice: check.orderPrice.originPrice,
      });
    }
    // 走储值卡时只用 optimumDiscount 选出的那张卡，账户里别的优惠不会被带上
    if ((discounts.discountItems ?? []).length > 0 && !options.ignoreDiscounts && !card) {
      throw new OrderRefusedError('账户有可用优惠，本流程不会自动选券；要按原价下单请显式忽略优惠');
    }
    step(`前置校验通过（服务端计价 ${money(check.orderPrice.discountedPrice)}）`);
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
  try {
    result = await api.createOrder({ data: payload.data, sign: payload.sign });
  } catch (error) {
    throw classifyCreateError(error, fast);
  }
  const order = result.order;
  step(`建单成功 ${order.orderId}（${order.status} ${money(order.price)}）`);

  return {
    order,
    payload,
    cancelAt: order.orderCancelTime || payload.timestamp + 15 * 60_000,
    cardPay: card ? await payByCard(api, order, card, step) : undefined,
  };
}

/** 建单结果的一句话付款说明：储值卡已付 / 储值卡失败要手动付 / 原价待支付 */
export function paymentNote(placed: PlacedOrder, deadline: string): string {
  const c = placed.cardPay;
  if (c?.paid) return `已用储值卡支付 ${money(c.payment)}${c.balance === undefined ? '' : `，余额 ${money(c.balance)}`}`;
  if (c) return `储值卡支付失败（${c.error}），请在 ${deadline} 前到小程序手动支付`;
  return `请在 ${deadline} 前到小程序支付，超时自动取消`;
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

/** 抢到后的通知：日期带星期、场地号、付款情况、订单号，方便直接转发组局和对账 */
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
    text: `${date.slice(5)} 周${week} ${selection.window.join('-')} · ${courts}｜${paymentNote(placed, deadline)}｜订单 ${placed.order.orderId}`,
  };
}

/** 建单后立刻用储值卡付款。只调一次、失败不重试也不抛错：订单已建好，最坏情况是退回手动支付 */
export async function payByCard(
  api: Api,
  order: OrderInfo,
  card: OptimumDiscountResult,
  step: (message: string) => void,
): Promise<CardPayOutcome> {
  const payment = card.discountedPrice;
  try {
    if (order.status !== 'UNPAID') throw new Error(`订单状态是 ${order.status}，不是待支付`);
    if (!order.companyId) throw new Error('建单结果里没有 companyId');
    const r = await api.startCardPay({
      orderId: order.orderId,
      franchiseCompanyId: order.companyId,
      selectedDiscountItems: card.discountItems,
      cardId: card.discountItems[0].code,
    });
    if (r?.status !== 'PAID') throw new Error(`支付返回状态 ${r?.status ?? '空'}`);
    const balance = r.cardShowInfo?.balance ?? undefined;
    step(`储值卡已支付 ${money(r.payment ?? payment)}${balance === undefined ? '' : `，余额 ${money(balance)}`}`);
    return { paid: true, payment: r.payment ?? payment, balance };
  } catch (error) {
    const message = (error as Error).message;
    step(`储值卡支付失败（${message}），订单仍待支付，请在 15 分钟内到小程序手动付款`);
    return { paid: false, payment, error: message };
  }
}

export type GrabOptions = {
  date: string;
  plan: Plan;
  /** 轮询到这个时刻为止（毫秒） */
  deadline: number;
  intervalMs: number;
  maxPrice: number;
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
  /** 确认场被抢走、即将回到下一轮重选时调用（用来清除 creatingAt） */
  onSlotTaken?: () => void;
  onHit?: (selection: Selection, attempts: number) => void;
  onPolled?: (attempts: number, ms: number) => void;
};

export type GrabResult =
  | { kind: 'not-on-sale' | 'not-enough' | 'cancelled' | 'already-booked' | 'all-started'; attempts: number }
  | { kind: 'over-price' | 'dry-run'; attempts: number; selection: Selection }
  | { kind: 'ordered'; attempts: number; selection: Selection; placed: PlacedOrder };

/**
 * 抢场主循环：轮询矩阵 → 选场 → 校验 → 建单。
 * - 查询出错（超时、限流、非 JSON）退避后继续，登录态失效立刻抛出；
 * - 校验时场被抢走，回去重新选场；
 * - 建单请求一旦发出，出任何错都不重试（OrderUnknownError）。
 */
export async function grab(api: Api, config: AppConfig, o: GrabOptions): Promise<GrabResult> {
  const alive = o.isAlive ?? (() => true);
  const now = o.now ?? Date.now;
  const random = o.random ?? Math.random;
  // 首轮整页建索引，之后只取覆盖目标场地的分页；定时抢场、捡漏、CLI book 共用
  const fetchRecords = createMatrixFetcher(api, config, o.date, o.plan.courts, o.log);
  let attempts = 0;
  let errors = 0;
  let onSale = false;
  let ownOrderLogged = false;

  for (;;) {
    if (!alive()) return { kind: 'cancelled', attempts };
    attempts += 1;

    // 捡漏：已经开打的时段不再订
    let plan = o.plan;
    if (o.pruneStarted) {
      const tz = config.release.tzOffset;
      const windows = o.plan.windows.filter(([start, end]) => {
        const anchor = watchAnchorMs(epochOf(o.date, start, tz), epochOf(o.date, end, tz), Boolean(o.pruneFromLastHour));
        return anchor - (o.pruneBeforeStartMs ?? 0) > now();
      });
      if (!windows.length) return { kind: 'all-started', attempts };
      plan = { ...o.plan, windows };
    }

    let selection: Selection | null = null;
    try {
      const started = now();
      const records = await fetchRecords();
      o.onPolled?.(attempts, now() - started);
      onSale = records.some((c) => c.rowList.some((r) => r.inSell === 'AVALIABLE_FOR_SALE'));
      if (o.stopIfOwnOrder) {
        // 分页模式下只看得到目标场地上的本人订单（已知局限）
        const targets = new Set(plan.courts);
        let ownHit = false;
        for (const court of records) {
          if (!targets.has(court.name)) continue;
          for (const row of court.rowList) {
            if (!row.curUserOrder) continue;
            if (!ownOrderLogged) {
              ownOrderLogged = true;
              const json = JSON.stringify(row.curUserOrder).replace(/1[3-9]\d{9}/g, (m) => maskMobile(m));
              o.log(`首次看到 curUserOrder（手机号已打码）：${json}`);
            }
            const s = toMinutes(row.startTime);
            const e = toMinutes(row.endTime);
            if (plan.windows.some(([ws, we]) => s < toMinutes(we) && e > toMinutes(ws))) {
              ownHit = true;
              break;
            }
          }
          if (ownHit) break;
        }
        if (ownHit) return { kind: 'already-booked', attempts };
      }
      selection = pickSelection(records, plan);
      errors = 0;
    } catch (error) {
      if (error instanceof LoginExpiredError) throw error;
      errors += 1;
      if (errors === 1 || errors % 10 === 0) {
        o.log(`第 ${attempts} 次查询出错（连续 ${errors} 次）：${(error as Error).message}`);
      }
    }

    if (selection) {
      o.onHit?.(selection, attempts);
      if (selection.totalPrice > o.maxPrice) return { kind: 'over-price', attempts, selection };
      if (!o.confirm) return { kind: 'dry-run', attempts, selection };
      if (!alive()) return { kind: 'cancelled', attempts };
      try {
        const placed = await placeOrder(api, config, {
          date: o.date,
          cells: selection.plans.flatMap((p) => p.cells),
          mobile: o.mobile,
          ignoreDiscounts: o.ignoreDiscounts,
          fast: o.fast,
          onStep: o.log,
          beforeCreate: () => {
            if (!alive()) throw new CancelledError();
            o.beforeCreate?.();
          },
        });
        return { kind: 'ordered', attempts, selection, placed };
      } catch (error) {
        if (error instanceof CancelledError) return { kind: 'cancelled', attempts };
        if (
          error instanceof LoginExpiredError ||
          error instanceof OrderRefusedError ||
          error instanceof OrderUnknownError
        ) {
          throw error;
        }
        if (error instanceof SlotTakenError) {
          o.onSlotTaken?.();
          o.log(`${error.message}，重新选场`);
        } else {
          errors += 1;
          o.log(`建单前的校验出错：${(error as Error).message}，重试`);
        }
      }
    }

    if (now() >= o.deadline) return { kind: onSale ? 'not-enough' : 'not-on-sale', attempts };
    if (attempts % 20 === 0 && errors === 0) {
      o.log(`第 ${attempts} 次轮询，还没凑够 ${o.plan.courtsNeeded} 块场`);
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
      await sleep(Math.min(baseInterval * 2 ** errors, cap));
    } else {
      await sleep(o.jitter ? baseInterval * (0.7 + 0.6 * random()) : baseInterval);
    }
  }
}
