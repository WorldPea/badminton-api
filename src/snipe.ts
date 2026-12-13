import type { Api, MatrixCourt, OptimumDiscountResult, OrderInfo } from './api.ts';
import type { AppConfig } from './config.ts';
import { AMBIGUOUS_RET_RE, cardDiscount, fetchMatrix, limitsForSelection, slotRejection, validPrice } from './domain.ts';
import { LoginExpiredError, MtopError } from './mtop.ts';
import { buildOrderPayload, type OrderPayload } from './orderPayload.ts';
import {
  choiceSelections, courtCandidates, flexSelections, isFlexPlan, isPreSellable, selectionFromPlans,
  validChoiceSelection, validFlexSelection, type BookingChoice, type Cell, type Plan, type Selection,
} from './select.ts';

/**
 * 准点狙击：开售前把候选场和储值卡折扣备好，按服务器时间让第一张建单刚好在开售后到达，之后按返回结果逐发补枪。
 *
 * 2026-12-09 实测的网关规则决定了打法（见 README「准点狙击」）：
 * - 同一账号同一时刻只能有一张建单在处理，并发的第二张返回 FAIL_BIZ_ACTION_TOO_FREQUENT；
 * - 名额检查在业务校验之前：开售前到达、注定被拒的建单也会占住名额直到它被拒；
 * - 被拒的建单返回后立刻可以再发；建单成功后有 5 秒以上冷却（FAIL_BIZ_ORDER_CREATE_RATE_LIMIT）。
 * 所以不能并发、不能提前连发，只能「一发打准，返回即补」。
 */

export type SnipeTarget = {
  window: [string, string];
  court: string;
  cells: Cell[];
};

export type SnipeCandidate = SnipeTarget & {
  /** 预先算好的储值卡折扣。无卡价时仍需单独授权原价建单。 */
  card: OptimumDiscountResult | null;
};

export type Shot = {
  n: number;
  court: string;
  /** 发出 / 返回时刻，相对开售时刻的毫秒数（按服务器时间） */
  sentAt: number;
  /** 网关收到这一发的时刻（相对开售，取自响应 traceId）；拿不到就是 undefined */
  arrivedAt?: number;
  backAt: number;
  result: string;
};

export type ChainResult =
  | { kind: 'ordered'; candidate: SnipeCandidate; order: OrderInfo; payload: OrderPayload; shots: Shot[] }
  /** 候选全部被抢 / 打满发数 / 过了截止：订单肯定没建成，可以继续轮询兜底 */
  | { kind: 'exhausted'; reason: string; shots: Shot[];
      rejected?: { kind: 'taken' | 'locked'; court: string; window: [string, string]; sent: number } }
  /** 结果说不清（超时、系统错误、成功冷却）：服务端可能已建单，不能再发 */
  | { kind: 'unknown'; reason: string; shots: Shot[] };

/** 开售前不检查在售标记，灵活双场每组使用同一时段的完整场次。 */
export function snipeTargets(records: MatrixCourt[], plan: Plan, maxPrice = Number.MAX_SAFE_INTEGER): SnipeTarget[] {
  if (plan.choices !== undefined || isFlexPlan(plan)) {
    const candidates = plan.choices !== undefined ? choiceSelections : flexSelections;
    return candidates(records, plan, maxPrice, isPreSellable).map(({ window, plans }) => ({
      window, court: plans.map(p => p.court).join('/'), cells: plans.flatMap(p => p.cells),
    }));
  }
  return [...courtCandidates(records, plan, isPreSellable)];
}

/**
 * 开售前备单：读整页矩阵列出全部候选，每个候选单独算储值卡折扣（折扣入参绑定具体场次，不能共用）。
 * 不截前几个：2026-12-11 演练 1 只备了 4 块，4 块开售后 0.3 秒内全没，A5、A3 撑到 1～1.7 秒却没轮到。
 */
export async function prearm(
  api: Api,
  config: AppConfig,
  date: string,
  plan: Plan,
  log: (text: string) => void,
  options: {
    onRecords?: (records: MatrixCourt[]) => void;
    quoteUntil?: number;
    maxPrice?: number;
  } = {},
): Promise<SnipeCandidate[]> {
  const records = await fetchMatrix(api, config, date);
  options.onRecords?.(records);
  if (plan.zoneFirst && plan.courts.some((name) => !records.some((c) => c.name === name))) {
    log('目标场地数据不完整，暂不备单');
    return [];
  }
  const max = options.maxPrice ?? config.maxPrice;
  const targets: SnipeCandidate[] = snipeTargets(records, plan, max)
    .filter((t) => validPrice(t.cells.reduce((n, c) => n + c.price, 0), max))
    .map((t) => ({ ...t, card: null }));
  if (!config.cardPay || !targets.length) return targets;

  // 各候选占用独立槽位，先返回的报价不能改变顺位。截止后不再补写报价。
  const until = options.quoteUntil ?? Infinity;
  const quiet = () => {};
  let next = 0;
  let stopped = false;
  const quote = async () => {
    while (!stopped && next < targets.length && Date.now() < until) {
      const target = targets[next++];
      const card = await cardDiscount(api, config, target.cells, date, quiet);
      if (!stopped && Date.now() < until) target.card = card;
    }
  };
  const done = Promise.all(Array.from({ length: Math.min(3, targets.length) }, quote));
  let timer: NodeJS.Timeout | undefined;
  try {
    if (Number.isFinite(until)) {
      const cutoff = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, until - Date.now()));
      });
      await Promise.race([done, cutoff]);
    } else {
      await done;
    }
  } finally {
    stopped = true;
    clearTimeout(timer);
  }
  const priced = targets.filter((t) => t.card).length;
  if (priced < targets.length) log(`储值卡询价完成，取得 ${priced}/${targets.length} 组有效报价`);
  return targets;
}

export type ShotKind = 'taken' | 'locked' | 'busy' | 'cooldown' | 'unknown' | 'card' | 'retry';

/**
 * 到达网关早于「开售时刻 + 这么多毫秒」的建单，按开售前处理。
 * 2026-12-10 实测开售翻转落在 T-193ms ~ T+48ms 之间，留到 T+100ms。
 */
export const PRE_OPEN_GRACE_MS = 100;

/** 旧任务依据回包时刻调整顺位，新任务改为遇到锁失败即回查。 */
export const LOCK_SWITCH_AFTER_MS = 150;

/** traceId 形如 8 位十六进制 IP + 13 位毫秒时间戳 + …，时间戳是网关收到请求的时刻（服务器时钟） */
export function traceTime(traceId: unknown): number | undefined {
  const m = typeof traceId === 'string' ? /^[0-9a-f]{8}(\d{13})/i.exec(traceId) : null;
  return m ? Number(m[1]) : undefined;
}

/** 只处理能确认未成交的拒单码，未知响应即使早到也不重发。 */
export function classifyShot(error: unknown, preOpen = false, backAt = 0): ShotKind {
  if (!(error instanceof MtopError) || error.ret.length !== 1) return 'unknown';
  const ret = error.ret[0];
  if (typeof ret !== 'string' || AMBIGUOUS_RET_RE.test(ret)) return 'unknown';
  const code = ret.split('::', 1)[0];
  if (code === 'FAIL_BIZ_ACTION_TOO_FREQUENT') return 'busy';
  if (code === 'FAIL_BIZ_ORDER_CREATE_RATE_LIMIT') return 'cooldown';
  const slot = slotRejection(error);
  if (slot === 'taken') return 'taken';
  if (slot === 'locked') {
    if (code === 'FAIL_BIZ_PIECE_USER_RESERVE_LOCK_FAILED' && backAt > LOCK_SWITCH_AFTER_MS) return 'locked';
    return preOpen ? 'retry' : 'taken';
  }
  if (code === 'FAIL_BIZ_DISCOUNT_INVALID') return preOpen ? 'retry' : 'card';
  if (code === 'FAIL_BIZ_NOT_ON_SALE' || code === 'FAIL_BIZ_RESERVE_MAX_DAY_OFFSET') return 'retry';
  return 'unknown';
}

export type ChainOptions = {
  stadiumId: number;
  date: string;
  mobile: string;
  candidates: SnipeCandidate[];
  /** 开售时刻（服务器毫秒），用来把日志换算成相对时间 */
  releaseAt: number;
  /** 服务器当前时间 */
  now: () => number;
  /** 最多发几张建单 */
  maxShots: number;
  /** 过了这个服务器时刻不再补枪 */
  deadline: number;
  isAlive?: () => boolean;
  maxPrice?: number;
  maxCardPayment?: number;
  allowFullPrice?: boolean;
  allowSingleFallback?: boolean;
  choices?: BookingChoice[];
  /** 连续无货达到此次数，或一次明确锁失败，转入查询新库存。 */
  refreshAfter?: number;
  beforeCreate?: (candidate: SnipeCandidate) => void;
  onCardRejected?: () => void;
};

/**
 * 逐发建单，只有确认未成交才会尝试下一次。无货或锁失败时按任务设置换场或回查。
 * 仅明确授权才允许去掉折扣改为原价建单。
 */
export async function fireChain(api: Api, o: ChainOptions): Promise<ChainResult> {
  const alive = o.isAlive ?? (() => true);
  const shots: Shot[] = [];
  const cands = o.candidates.map((c) => ({ ...c }));
  const maxPrice = o.maxPrice ?? Number.MAX_SAFE_INTEGER;
  let consecutiveTaken = 0;
  let i = 0;
  while (i < cands.length) {
    if (shots.length >= o.maxShots) return { kind: 'exhausted', reason: `打满 ${o.maxShots} 发`, shots };
    if (!alive()) return { kind: 'exhausted', reason: '任务已取消', shots };

    const c = cands[i];
    const selection = selectionOf(c);
    const total = selection.totalPrice;
    const { choices } = o;
    const explicit = choices !== undefined;
    const limits = explicit || o.allowSingleFallback === true
      ? limitsForSelection(maxPrice, o.maxCardPayment, selection.hours / 2)
      : { maxPrice, maxCardPayment: o.maxCardPayment ?? maxPrice };
    const allowed = explicit ? validChoiceSelection(selection, choices, o.maxPrice ?? 0)
      : o.allowSingleFallback === true ? validFlexSelection(selection, o.maxPrice ?? 0) : selection.plans.length === 1;
    if (!allowed || c.court !== selection.plans.map(p => p.court).join('/') ||
        !validPrice(total, limits.maxPrice) || c.cells.some(cell => !validPrice(cell.price, limits.maxPrice))) {
      i++;
      continue;
    }
    if (c.card && (
      c.card.originPrice !== total ||
      c.card.discountedPrice > total ||
      !validPrice(c.card.discountedPrice, limits.maxCardPayment)
    )) {
      c.card = null;
    }
    if (!c.card && o.allowFullPrice !== true) {
      i++;
      continue;
    }
    const payload = buildOrderPayload({
      stadiumId: o.stadiumId,
      date: o.date,
      contactMobile: o.mobile,
      cells: c.cells,
      discountItems: c.card?.discountItems,
      payment: c.card?.discountedPrice,
    });
    if (o.beforeCreate) {
      if (o.now() >= o.deadline) return { kind: 'exhausted', reason: '过了补枪截止时刻', shots };
      o.beforeCreate(c);
    }
    const sent = o.now();
    if (sent >= o.deadline) return { kind: 'exhausted', reason: '过了补枪截止时刻', shots };
    const shot: Shot = { n: shots.length + 1, court: c.court, sentAt: sent - o.releaseAt, backAt: 0, result: '' };
    shots.push(shot);
    try {
      const r = await api.createOrder({ data: payload.data, sign: payload.sign });
      shot.backAt = o.now() - o.releaseAt;
      shot.arrivedAt = relative(traceTime(r.traceId), o.releaseAt);
      if (typeof r.order?.orderId !== 'string' || !r.order.orderId.trim()) {
        shot.result = '建单响应缺少订单号';
        return { kind: 'unknown', reason: shot.result, shots };
      }
      shot.result = 'SUCCESS';
      return { kind: 'ordered', candidate: c, order: r.order, payload, shots };
    } catch (error) {
      shot.backAt = o.now() - o.releaseAt;
      if (error instanceof LoginExpiredError) throw error;
      shot.result = error instanceof MtopError ? error.ret.join(',') || error.message : String(error);
      if (error instanceof MtopError) {
        shot.arrivedAt = relative(traceTime((error.detail as { traceId?: unknown } | undefined)?.traceId), o.releaseAt);
      }
      if (o.refreshAfter && slotRejection(error) === 'locked') {
        return { kind: 'exhausted', reason: '锁失败，重新查询库存', shots,
          rejected: { kind: 'locked', court: c.court, window: c.window, sent } };
      }
      const preOpen = !o.refreshAfter && (shot.arrivedAt ?? shot.sentAt) < PRE_OPEN_GRACE_MS;
      const kind = classifyShot(error, preOpen, shot.backAt);
      if (kind !== 'taken') consecutiveTaken = 0;
      switch (kind) {
        case 'taken':
          if (o.refreshAfter && ++consecutiveTaken >= o.refreshAfter) {
            return { kind: 'exhausted', reason: `连续 ${consecutiveTaken} 次无货，重新查询库存`, shots,
              rejected: { kind: 'taken', court: c.court, window: c.window, sent } };
          }
          i += 1;
          break;
        case 'locked':
          cands.push(...cands.splice(i, 1));
          break;
        case 'busy':
          await new Promise((r) => setTimeout(r, 20));
          break;
        case 'card':
          o.onCardRejected?.();
          if (!c.card) return { kind: 'exhausted', reason: `建单被拒：${shot.result}`, shots };
          c.card = null;
          break;
        case 'retry':
          break;
        case 'cooldown':
        case 'unknown':
          return { kind: 'unknown', reason: shot.result, shots };
      }
    }
  }
  return { kind: 'exhausted', reason: '没有剩余的合格候选', shots };
}

function relative(at: number | undefined, releaseAt: number): number | undefined {
  return at === undefined ? undefined : at - releaseAt;
}

/** 把一发发的经过压成一行日志；「已被预订」只留错误码，其他拒单留原文（开售前的措辞还没见过） */
export function shotsText(shots: Shot[]): string {
  const t = (ms: number) => `T${ms >= 0 ? '+' : ''}${Math.round(ms)}ms`;
  return shots
    .map((s) => {
      const result = /PIECE_INVENTORY_NONE/.test(s.result) ? s.result.split('::')[0] : s.result.slice(0, 80);
      const arrived = s.arrivedAt === undefined ? '' : ` 到 ${t(s.arrivedAt)}`;
      return `#${s.n} ${s.court} 发 ${t(s.sentAt)}${arrived} 回 ${t(s.backAt)} ${result}`;
    })
    .join('；');
}

/** 候选转成和轮询抢场一样的 Selection，复用下单通知与记录 */
export function selectionOf(c: SnipeCandidate): Selection {
  const groups = Map.groupBy(c.cells, cell => cell.court);
  return selectionFromPlans(c.window, Array.from(groups, ([court, cells]) => ({ court, cells })));
}
