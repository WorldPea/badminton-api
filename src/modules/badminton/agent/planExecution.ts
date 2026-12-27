import { yuanToCents } from '../../../shared/money.ts';
import { makeDraft, questions } from './draft.ts';
import { inspectCourts } from './inventory.ts';
import type { BookingPlan } from './planTypes.ts';
import type { AgentConfig, AgentReads, AgentReply, BookingAction, BookingDraft } from './types.ts';

const ask = (text: string) => ({ action: 'ask' as const, text });
export const futurePrice = '定时和捡漏任务不能持续按卡价筛选。要先查本次卡价，还是仅按原价上限准备任务？';

/** 已发出的只读请求可能不会立刻结束。停止后不等待，也不采纳迟到的结果。 */
async function read<T>(signal: AbortSignal, query: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  try {
    const value = await Promise.race([query(), stopped.promise]);
    signal.throwIfAborted();
    return value;
  } catch {
    signal.throwIfAborted();
    throw new Error('未能确认完整场次或卡价，请先核对登录态、本人订单及场次矩阵。未提交任何操作。');
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** 仅接收已核对原话的计划。库存与报价只参与本地决策，永不回传模型。 */
export async function executePlan(
  plan: BookingPlan, config: AgentConfig, now: number, reads: AgentReads, signal: AbortSignal,
): Promise<AgentReply> {
  signal.throwIfAborted();
  const { mode, date, window, courts, courtsNeeded, maxPrice, daysBefore, at, until, intervalSeconds } = plan;
  if (!mode) return ask(questions.action);
  function prepare(action: BookingAction): BookingDraft | ReturnType<typeof ask> {
    const timing = action === 'release' ? { daysBefore, at } : action === 'watch' ? { until, intervalSeconds } : {};
    try {
      return makeDraft({ action, date, window, courts, courtsNeeded, maxPrice, ...timing }, config, now);
    } catch (error) {
      if (error instanceof Error) return ask(error.message);
      throw error;
    }
  }

  const quote = plan.needQuote || plan.cardMaxYuan !== undefined;
  if (mode === 'release' || mode === 'watch') return quote ? ask(futurePrice) : prepare(mode);
  const draft = prepare('preview');
  if (draft.action === 'ask') return draft;
  let cardLimit: number | undefined;
  if (plan.cardMaxYuan !== undefined) {
    try {
      cardLimit = yuanToCents(plan.cardMaxYuan, Number.MAX_SAFE_INTEGER);
    } catch {
      return ask(questions.cardPrice);
    }
  }

  const { info, cells } = await read(signal, () => inspectCourts(draft.params, reads, config.maxPrice));
  if (info.status === 'available') {
    let allowed = mode === 'book' || (mode === 'conditional' && plan.ifAvailable === 'book');
    if (quote) {
      const price = await read(signal, () => reads.quote(draft.params.date, cells));
      info.cardPrice = price !== null && Number.isSafeInteger(price) && price > 0 && price <= (info.totalPrice ?? 0) ? price : null;
      if (info.cardPrice === null) allowed = false;
      if (cardLimit !== undefined) {
        const met = info.cardPrice !== null && (plan.cardStrict ? info.cardPrice < cardLimit : info.cardPrice <= cardLimit);
        allowed &&= met;
        const limit = `整单卡价${plan.cardStrict ? '低于' : '不超过'} ${plan.cardMaxYuan} 元`;
        const result = info.cardPrice === null ? '无合格报价' : met ? '已满足' : '未满足';
        draft.timing = `${limit}，${result}。仅本次试算有效，未授权扣卡。`;
      }
    }
    return { ...draft, action: allowed ? 'book' : 'preview', inventory: info };
  }

  if (mode === 'conditional') {
    const shortage = draft.params.courtsNeeded - info.available.length;
    const watch = info.status === 'insufficient' && plan.ifInsufficient === 'watch' &&
      (plan.shortBy === undefined || shortage === plan.shortBy);
    const release = info.status === 'notOnSale' && plan.ifNotOnSale === 'release';
    if (watch || release) {
      if (quote) return ask(futurePrice);
      const task = prepare(watch ? 'watch' : 'release');
      return task.action === 'ask' ? task : { ...task, inventory: info };
    }
  }
  return { ...draft, inventory: info };
}
