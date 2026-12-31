import { yuanToCents } from '../../../shared/money.ts';
import { makeDraft, questions } from './draft.ts';
import { inspectCourts } from './inventory.ts';
import type { CheckedPlan } from './planGuard.ts';
import { futurePrice } from './prompt.ts';
import type { AgentConfig, AgentReads, AgentReply, BookingAction, BookingDraft } from './types.ts';

export { futurePrice } from './prompt.ts';
const ask = (text: string) => ({ action: 'ask' as const, text });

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

function attachNote(reply: AgentReply, note?: string): AgentReply {
  if (!note || !('params' in reply)) return reply;
  return { ...reply, timing: [reply.timing, note].filter(Boolean).join(' · ') };
}

/** 仅接收已核对原话的计划。库存与报价只参与本地决策，永不回传模型。 */
export async function executePlan(
  plan: CheckedPlan, config: AgentConfig, now: number, reads: AgentReads, signal: AbortSignal,
): Promise<AgentReply> {
  signal.throwIfAborted();
  const { mode, date, window, windows, courts, courtsNeeded, maxPrice, daysBefore, at, until, intervalSeconds, reviewNote } = plan;
  if (!mode) return ask(questions.action);
  const withNote = (reply: AgentReply, extra?: string) => attachNote(attachNote(reply, extra), reviewNote);
  function prepare(action: BookingAction, singleWindow?: [string, string]): BookingDraft | ReturnType<typeof ask> {
    const timing = action === 'release' ? { daysBefore, at } : action === 'watch' ? { until, intervalSeconds } : {};
    const slot = singleWindow ? { window: singleWindow } : windows?.length ? { windows } : { window };
    try {
      return makeDraft({ action, date, ...slot, courts, courtsNeeded, maxPrice, ...timing }, config, now);
    } catch (error) {
      if (error instanceof Error) return ask(error.message);
      throw error;
    }
  }

  const quote = plan.needQuote || plan.cardMaxYuan !== undefined;
  if (mode === 'release' || mode === 'watch') return quote ? ask(futurePrice) : withNote(prepare(mode));
  let cardLimit: number | undefined;
  if (plan.cardMaxYuan !== undefined) {
    try {
      cardLimit = yuanToCents(plan.cardMaxYuan, Number.MAX_SAFE_INTEGER);
    } catch {
      return ask(questions.cardPrice);
    }
  }

  // 多时段查场复用同日矩阵，按用户给出的备选顺序依次尝试命中。
  let cachedRecords: Awaited<ReturnType<AgentReads['matrix']>> | undefined;
  const cachedReads: AgentReads = {
    matrix: async d => cachedRecords ??= await reads.matrix(d),
    quote: reads.quote,
  };
  const candidateWindows = windows?.length ? windows : (window ? [window] : []);
  if (!candidateWindows.length) return ask(questions.window);
  // 先校验所有备选时段均合法且未开场。
  for (const w of candidateWindows) {
    const check = prepare('preview', w);
    if (check.action === 'ask') return check;
  }

  let firstAttempt: { draft: BookingDraft; info: Awaited<ReturnType<typeof inspectCourts>>['info'] } | undefined;
  for (const [index, w] of candidateWindows.entries()) {
    const draft = prepare('preview', w);
    if (draft.action === 'ask') return draft;
    const { info, cells } = await read(signal, () => inspectCourts(draft.params, cachedReads, config.maxPrice));
    firstAttempt ??= { draft, info };
    if (info.status === 'available') {
      let allowed = mode === 'book' || (mode === 'conditional' && plan.ifAvailable === 'book');
      if (quote) {
        const price = await read(signal, () => cachedReads.quote(draft.params.date, cells));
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
      const hitNote = candidateWindows.length > 1
        ? `按备选顺序命中第 ${index + 1} 时段 ${w.join('–')}` : undefined;
      if (allowed || !quote || cardLimit === undefined || index === candidateWindows.length - 1) {
        return withNote({ ...draft, action: allowed ? 'book' : 'preview', inventory: info }, hitNote);
      }
    }
  }

  const { draft, info } = firstAttempt!;
  const multiMissedNote = candidateWindows.length > 1
    ? `备选时段 ${candidateWindows.map(w => w.join('–')).join(' › ')} 均未凑足` : undefined;
  if (mode === 'conditional') {
    const shortage = draft.params.courtsNeeded - info.available.length;
    const watch = info.status === 'insufficient' && plan.ifInsufficient === 'watch' &&
      (plan.shortBy === undefined || shortage === plan.shortBy);
    const release = info.status === 'notOnSale' && plan.ifNotOnSale === 'release';
    if (watch || release) {
      if (quote) return ask(futurePrice);
      const task = prepare(watch ? 'watch' : 'release');
      return task.action === 'ask' ? task : withNote({ ...task, inventory: info }, multiMissedNote);
    }
  }
  return withNote({ ...draft, inventory: info }, multiMissedNote);
}
