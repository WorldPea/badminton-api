import { createApi, type Api, type MatrixCourt, type MatrixData } from './api.ts';
import { LoginExpiredError, MtopClient, MtopError, type Credentials } from './mtop.ts';
import { defaultTransport, fetchTransport, type PrefetchLog, type Transport } from './transport.ts';
import type { RequestObservation } from './requestObservation.ts';
import { isFlexPlan, select, tileCourt, type Plan } from './select.ts';

export type PrefetchRead = (
  params: Parameters<Api['matrixPrice']>[0], signal: AbortSignal, observe?: (event: RequestObservation) => void,
) => Promise<MatrixData>;

export type Snapshot = { sent: number; received: number; records: MatrixCourt[] };

export function inventoryReader(credentials: Credentials, timeoutMs: number): PrefetchRead {
  return (params, signal, observe) => {
    const prefetchLog: PrefetchLog = {};
    const client = new MtopClient({ ...credentials }, {
      retryToken: false, timeoutMs,
      observe: observe && (event => observe({ ...event, ...prefetchLog })),
      transport: (url, req) => fetchTransport(url, { ...req, signal, prefetchLog }),
    });
    return createApi(client).matrixPrice(params);
  };
}

export function orderTransport(credentials: Credentials, onOrderSent: (read: PrefetchRead) => void): Transport {
  const read = inventoryReader(credentials, QUERY_TIMEOUT_MS);
  return (url, req) => {
    if (req.method === 'POST' && url.includes('/mtop.sports.centre.c.trade.order.create/')) {
      req = { ...req, onSent: () => onOrderSent(read) };
    }
    return defaultTransport(url, req);
  };
}

/** 只控制库存预取和明确拒单后立即换场，不延长准点建单和高频轮询。 */
export const PREFETCH_WINDOW_MS = 15_000;
const QUERY_TIMEOUT_MS = 1500;
const BASE_AGE_MS = 1000;
const MAX_AGE_MS = 1800;
const MAX_SINCE_RECEIVED_MS = 600;
const INTERVAL_MS = 600;

export function prefetchBudget() {
  return { remaining: 25, nextAt: 0 };
}

/** 仅用于只读库存。建单返回相同的超时码时，仍须按结果未知停单。 */
function prefetchTimedOut(error: unknown): boolean {
  if (error instanceof LoginExpiredError) return false;
  if (error instanceof MtopError) {
    const [ret] = error.ret;
    return error.ret.length === 1 && typeof ret === 'string' &&
      ['FAIL_SYS_TIMEOUT', 'FAIL_SYS_SERVICE_TIMEOUT', 'FAIL_SYS_HSF_TIMEOUT'].includes(ret.split('::', 1)[0]);
  }
  return error instanceof Error && error.name === 'TimeoutError';
}

/** 准点与轮询共用额度，每次建单等待期独立保存快照，结束时不等网络。 */
export function startPrefetch(
  releaseAt: number, now: () => number, alive: () => boolean, read: (signal: AbortSignal) => Promise<MatrixCourt[]>,
  budget = prefetchBudget(),
): () => Snapshot | undefined {
  const cutoff = releaseAt + PREFETCH_WINDOW_MS;
  let due = Math.max(Math.max(releaseAt, now()) + 100, budget.nextAt);
  if (budget.remaining <= 0 || due >= cutoff) return () => undefined;
  const controller = new AbortController();
  let latest: Snapshot | undefined;
  const tick = async () => {
    try {
      const sent = now();
      if (controller.signal.aborted || !alive() || sent >= cutoff || budget.remaining <= 0) return;
      if (sent < due) {
        timer = setTimeout(tick, Math.ceil(due - sent));
        return;
      }
      const timeout = AbortSignal.timeout(Math.ceil(Math.min(QUERY_TIMEOUT_MS, cutoff - sent)));
      const signal = AbortSignal.any([controller.signal, timeout]);
      budget.remaining--;
      try {
        const pending = read(signal);
        // 请求已交给传输层后再起算间隔，不把网络等待时间叠加进去。
        budget.nextAt = now() + INTERVAL_MS;
        const records = await pending;
        const received = now();
        latest = !signal.aborted && received < cutoff && received - sent <= QUERY_TIMEOUT_MS
          ? { sent, received, records } : undefined;
      } catch (error) {
        if (controller.signal.aborted) return;
        if (!prefetchTimedOut(error)) throw error;
        latest = undefined;
        budget.nextAt = Math.max(budget.nextAt, sent + INTERVAL_MS);
      }
      if (controller.signal.aborted || !alive() || now() >= cutoff) return;
      due = budget.nextAt;
      if (budget.remaining > 0 && due < cutoff) timer = setTimeout(tick, Math.max(0, Math.ceil(due - now())));
    } catch {
      // 主动取消只消耗本轮，限流、登录失效及其他异常停用本任务的预取。
      if (!controller.signal.aborted) budget.remaining = 0;
      latest = undefined;
    }
  };
  let timer = setTimeout(tick, Math.max(0, Math.ceil(due - now())));
  return () => {
    if (controller.signal.aborted) return;
    clearTimeout(timer);
    controller.abort();
    return latest;
  };
}

/** 只用本次建单发出后启动的查询，避免把上次未开售期间的慢响应当作新库存。 */
export function usableInventory(
  snapshot: Snapshot, now: number, plan: Plan, failed: { court: string; window: string[]; sent: number }, maxPrice: number,
): boolean {
  const { sent, received, records } = snapshot;
  if (!(failed.sent <= sent && sent <= received && received <= now && received - sent <= QUERY_TIMEOUT_MS)) return false;
  const age = now - sent;
  if (age > MAX_AGE_MS || (age > BASE_AGE_MS && now - received > MAX_SINCE_RECEIVED_MS)) return false;
  if (!completeInventory(records, plan, 'open')) return false;
  const next = select(records, plan, maxPrice);
  return !!next && (next.window.join('-') !== failed.window.join('-') ||
    next.plans.map(p => p.court).join('/') !== failed.court);
}

export function completeInventory(records: MatrixCourt[], plan: Plan, phase: 'preopen' | 'open'): boolean {
  if (!Array.isArray(records) || (!plan.choices && plan.courtsNeeded !== 1 && !isFlexPlan(plan))) return false;
  if (records.some(c => !c?.name || !Array.isArray(c.rowList) || c.rowList.some(r =>
    typeof r?.startTime !== 'string' || typeof r.endTime !== 'string' || !(r.startTime < r.endTime)))) return false;
  const courts = new Map(records.map(c => [c.name, c]));
  if (courts.size !== records.length) return false;
  const targets = plan.choices ?? plan.windows.map(window => ({ window, courts: plan.courts }));
  for (const choice of targets) {
    for (const name of choice.courts) {
      const court = courts.get(name);
      if (!court) return false;
      const rows = court.rowList.filter(r => r.startTime < choice.window[1] && r.endTime > choice.window[0]);
      const cells = tileCourt(court, choice.window, r =>
        (r.inSell === 'AVALIABLE_FOR_SALE' || (phase === 'preopen' && r.inSell === 'NO_AVALIABLE_FOR_SALE')) &&
        (r.inventory === 0 || r.inventory === 1) && !!r.commodityId && r.pieceId != null);
      if (!cells || cells.length !== rows.length) return false;
    }
  }
  return true;
}
