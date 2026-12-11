import type { Api, MatrixCourt, OptimumDiscountResult, OrderInfo } from './api.ts';
import type { AppConfig } from './config.ts';
import { AMBIGUOUS_RET_RE, cardDiscount, fetchMatrix } from './domain.ts';
import { LoginExpiredError, MtopError } from './mtop.ts';
import { buildOrderPayload, type OrderPayload } from './orderPayload.ts';
import { isPreSellable, tileCourt, toMinutes, type Cell, type Plan, type Selection } from './select.ts';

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
  /** 预先算好的储值卡折扣；null = 原价建单 */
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
  | { kind: 'exhausted'; reason: string; shots: Shot[] }
  /** 结果说不清（超时、系统错误、成功冷却）：服务端可能已建单，不能再发 */
  | { kind: 'unknown'; reason: string; shots: Shot[] };

/** 纯函数：按窗口优先级、再按场地优先级列出开售前就能确定的候选（只支持每次 1 块场） */
export function snipeTargets(records: MatrixCourt[], plan: Plan): SnipeTarget[] {
  const byName = new Map(records.map((c) => [c.name, c]));
  const out: SnipeTarget[] = [];
  for (const window of plan.windows) {
    for (const court of plan.courts) {
      const c = byName.get(court);
      if (!c) continue;
      const cells = tileCourt(c, window, isPreSellable);
      if (cells) out.push({ window, court, cells });
    }
  }
  return out;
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
): Promise<SnipeCandidate[]> {
  const targets = snipeTargets(await fetchMatrix(api, config, date), plan);
  const quiet = () => {};
  return Promise.all(
    targets.map(async (t) => ({ ...t, card: await cardDiscount(api, config, t.cells, date, quiet) })),
  );
}

/** 场被别人订走（窄口径：「不可订」「无场」可能是未开售的措辞，不算） */
const TAKEN_RE = /INVENTORY|已被|已订|已占|售罄|锁定|库存|occupied|sold/i;
/** 储值卡/计价相关的拒单：去掉折扣按原价再打 */
const CARD_RE = /DISCOUNT|CARD|PAYMENT|PRICE|优惠|储值|金额|价格/i;

export type ShotKind = 'taken' | 'locked' | 'busy' | 'cooldown' | 'unknown' | 'card' | 'retry';

/**
 * 到达网关早于「开售时刻 + 这么多毫秒」的建单，按开售前处理。
 * 2026-12-10 实测开售翻转落在 T-193ms ~ T+48ms 之间，留到 T+100ms。
 */
export const PRE_OPEN_GRACE_MS = 100;

/**
 * 锁失败（FAIL_BIZ_PIECE_USER_RESERVE_LOCK_FAILED::系统繁忙）在开售后这么多毫秒之后才返回：
 * 这块场正被别人下单锁着，先打下一块，把它挪到候选末尾（对方没成交放出来还能再打）。
 * 2026-12-11 演练 1 第一发 B5 到达 T-131、T+376 才回锁失败，原场再打 T+405 到已无库存。
 */
export const LOCK_SWITCH_AFTER_MS = 150;

/** traceId 形如 8 位十六进制 IP + 13 位毫秒时间戳 + …，时间戳是网关收到请求的时刻（服务器时钟） */
export function traceTime(traceId: unknown): number | undefined {
  const m = typeof traceId === 'string' ? /^[0-9a-f]{8}(\d{13})/i.exec(traceId) : null;
  return m ? Number(m[1]) : undefined;
}

/**
 * 纯函数：一发建单失败后怎么办。
 * preOpen = 这一发在开售前（含 PRE_OPEN_GRACE_MS 余量）到达：开售前的拒单措辞没见过，
 * 除了明确的「已被预订」，业务拒单一律当「还没开售」重打同一块场（也不去掉储值卡）。
 * backAt = 这一发返回时刻（相对开售）；锁失败过了 LOCK_SWITCH_AFTER_MS 才回，不论何时到达都换场。
 */
export function classifyShot(error: unknown, preOpen = false, backAt = 0): ShotKind {
  if (!(error instanceof MtopError) || error.ret.length === 0) return 'unknown';
  const joined = error.ret.join(',');
  if (/ACTION_TOO_FREQUENT/.test(joined)) return 'busy';
  if (/ORDER_CREATE_RATE_LIMIT/.test(joined)) return 'cooldown';
  if (AMBIGUOUS_RET_RE.test(joined) || !/FAIL_BIZ_/.test(joined)) return 'unknown';
  if (/PIECE_USER_RESERVE_LOCK_FAILED/.test(joined) && backAt > LOCK_SWITCH_AFTER_MS) return 'locked';
  if (preOpen && !/PIECE_INVENTORY_NONE/.test(joined)) return 'retry';
  if (TAKEN_RE.test(joined)) return 'taken';
  if (CARD_RE.test(joined)) return 'card';
  return 'retry';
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
};

/**
 * 从第一个候选开始逐发建单，每发返回后立刻决定下一发：
 * 成功 → 结束；被订走 → 换下一个候选；锁失败且开售后才回 → 挪到末尾先打下一个；未开售等业务拒单 → 同一候选再打；
 * 名额被占（busy）→ 稍等 20ms 再打；卡/计价拒单 → 去掉折扣再打；
 * 超时 / 系统错误 / 成功冷却 → 结果未知，停。登录失效直接抛出。
 */
export async function fireChain(api: Api, o: ChainOptions): Promise<ChainResult> {
  const alive = o.isAlive ?? (() => true);
  const shots: Shot[] = [];
  const cands = o.candidates.map((c) => ({ ...c }));
  let i = 0;
  while (i < cands.length) {
    if (shots.length >= o.maxShots) return { kind: 'exhausted', reason: `打满 ${o.maxShots} 发`, shots };
    if (o.now() > o.deadline) return { kind: 'exhausted', reason: '过了补枪截止时刻', shots };
    if (!alive()) return { kind: 'exhausted', reason: '任务已取消', shots };

    const c = cands[i];
    const payload = buildOrderPayload({
      stadiumId: o.stadiumId,
      date: o.date,
      contactMobile: o.mobile,
      cells: c.cells,
      discountItems: c.card?.discountItems,
      payment: c.card?.discountedPrice,
    });
    const sent = o.now();
    const shot: Shot = { n: shots.length + 1, court: c.court, sentAt: sent - o.releaseAt, backAt: 0, result: '' };
    shots.push(shot);
    try {
      const r = await api.createOrder({ data: payload.data, sign: payload.sign });
      shot.backAt = o.now() - o.releaseAt;
      shot.arrivedAt = relative(traceTime(r.traceId), o.releaseAt);
      shot.result = 'SUCCESS';
      return { kind: 'ordered', candidate: c, order: r.order, payload, shots };
    } catch (error) {
      shot.backAt = o.now() - o.releaseAt;
      if (error instanceof LoginExpiredError) throw error;
      shot.result = error instanceof MtopError ? error.ret.join(',') || error.message : (error as Error).message;
      if (error instanceof MtopError) {
        shot.arrivedAt = relative(traceTime((error.detail as { traceId?: unknown } | undefined)?.traceId), o.releaseAt);
      }
      // 拿不到到达时刻就用发出时刻（只会更早），宁可多当一次「未开售」重打
      const preOpen = (shot.arrivedAt ?? shot.sentAt) < PRE_OPEN_GRACE_MS;
      switch (classifyShot(error, preOpen, shot.backAt)) {
        case 'taken':
          i += 1;
          break;
        case 'locked':
          cands.push(...cands.splice(i, 1));
          break;
        case 'busy':
          await new Promise((r) => setTimeout(r, 20));
          break;
        case 'card':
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
  return { kind: 'exhausted', reason: '候选场都被订走了', shots };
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
  return {
    window: c.window,
    plans: [{ court: c.court, cells: c.cells }],
    totalPrice: c.cells.reduce((sum, x) => sum + x.price, 0),
    hours: c.cells.reduce((sum, x) => sum + (toMinutes(x.endTime) - toMinutes(x.startTime)) / 60, 0),
  };
}
