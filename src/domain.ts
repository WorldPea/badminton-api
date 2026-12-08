import type { Api, MatrixCourt, OrderInfo } from './api.ts';
import type { AppConfig } from './config.ts';
import { LoginExpiredError, MtopError } from './mtop.ts';
import { buildOrderPayload, type OrderPayload } from './orderPayload.ts';
import { select, type Cell, type Plan, type Selection } from './select.ts';
import { money, sleep } from './util.ts';

/** CLI 和本地服务共用的订场流程，避免两处实现漂移 */

/** 提前多久开始轮询：本机时钟慢一点也不会错过开售；开售前的请求只会返回未开售，顺带把连接建好 */
export const POLL_LEAD_MS = 1500;
/** 极速模式在开售前后这段窗口内收紧轮询间隔，之后自动回落避免持续高频触发限流 */
export const BURST_WINDOW_MS = 5_000;
export const BURST_INTERVAL_MS = 150;
/** 连续出错时的最长退避间隔 */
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
};

const SLOT_TAKEN_RE = /已被|已订|已占|库存|不可订|售罄|锁定|无场|occupied|sold|stock|inventory/i;
const AMBIGUOUS_RET_RE = /FAIL_SYS_|TIMEOUT|TIME_OUT|UNKNOWN|LIMIT_FLOW|TRAFFIC/i;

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

  if (fast) {
    step('极速模式：跳过前置校验，直接建单');
  } else {
    const skus = [...new Set(cells.map((c) => c.sku))];
    const localOriginPrice = cells.reduce((sum, c) => sum + c.price, 0);

    // 三项只读前置校验互不依赖，并发发出省掉两次串行网络往返
    const [check, condition, initialDiscounts] = await Promise.all([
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
    ]);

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
    if ((discounts.discountItems ?? []).length > 0 && !options.ignoreDiscounts) {
      throw new OrderRefusedError('账户有可用优惠，本流程不会自动选券；要按原价下单请显式忽略优惠');
    }
    step(`前置校验通过（服务端计价 ${money(check.orderPrice.discountedPrice)}）`);
  }

  const payload = buildOrderPayload({
    stadiumId: config.stadiumId,
    date,
    contactMobile: mobile,
    cells,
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
  };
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
  | { kind: 'not-on-sale' | 'not-enough' | 'cancelled'; attempts: number }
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
  let attempts = 0;
  let errors = 0;
  let onSale = false;

  for (;;) {
    if (!alive()) return { kind: 'cancelled', attempts };
    attempts += 1;

    let selection: Selection | null = null;
    try {
      const started = Date.now();
      const records = await fetchMatrix(api, config, o.date);
      o.onPolled?.(attempts, Date.now() - started);
      onSale = records.some((c) => c.rowList.some((r) => r.inSell === 'AVALIABLE_FOR_SALE'));
      selection = pickSelection(records, o.plan);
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

    if (Date.now() >= o.deadline) return { kind: onSale ? 'not-enough' : 'not-on-sale', attempts };
    if (attempts % 20 === 0 && errors === 0) {
      o.log(`第 ${attempts} 次轮询，还没凑够 ${o.plan.courtsNeeded} 块场`);
    }
    const baseInterval =
      o.fast && o.burstUntil && Date.now() < o.burstUntil
        ? Math.min(o.intervalMs, BURST_INTERVAL_MS)
        : o.intervalMs;
    await sleep(errors ? Math.min(baseInterval * 2 ** errors, MAX_BACKOFF_MS) : baseInterval);
  }
}
