import { runAgent } from '../../../core/index.ts';
import { redact } from '../../../core/diagnostics.ts';
import { AgentLoopError } from '../../../core/loop.ts';
import { unavailable } from './client.ts';
import { localAnswer } from './conversation.ts';
import { executePlan, futurePrice } from './planExecution.ts';
import { checkPlan, checkedView, discussing, independentBooking, initialPlan, partialNewPlan, pendingSupplement, requiresTaskCardPrice } from './planGuard.ts';
import { planInstructions, planSession, type PlanContext } from './planTools.ts';
import type { BookingPlan, PlanToolName } from './planTypes.ts';
import { plain } from './preferences.ts';
import { badReply, bookingError, history, questions } from './prompt.ts';
import { multipleDays } from './semantics.ts';
import type { AgentConfig, AgentOptions, AgentReply, AgentSettings } from './types.ts';

export function currentText(raw: unknown): string {
  const text = history(raw).at(-1)!.content;
  // “查订单 2027-01-01”中的日期不是订单号。只对检查副本归一，发给模型的仍是原话。
  const screening = text.normalize('NFKC').replace(/(?<![\w-])\d{4}-\d{2}-\d{2}(?![\w-])/g, '日期');
  if (redact(screening) !== screening) return bookingError(new AgentLoopError('sensitive'));
  return text;
}

/** 两个评测入口共用一轮选工具。旧页面摘要不能用来恢复服务端条件。 */
export async function runPlan(
  settings: AgentSettings, config: AgentConfig, text: string, now: number,
  { send, signal, deadline }: Pick<AgentOptions, 'send' | 'signal'> & { deadline?: AbortSignal },
  context: Pick<PlanContext, 'plan' | 'explain'> & { onAsk?: BookingPlan }, state?: Parameters<typeof planInstructions>[2],
): Promise<AgentReply> {
  if (!send) throw new Error(unavailable);
  const fresh = !state?.draft && !state?.pending;
  const session = planSession({
    ...context,
    plan: (plan, signal) => context.plan(fresh ? initialPlan(plan, text, config, now) : plan, signal),
    view: (action, date) => checkedView(action, date, text, config, now),
  });
  try {
    return await runAgent<AgentReply, PlanToolName>(settings, [{ role: 'user', content: text }], {
      instructions: planInstructions(config, now, state), ...session, strictToolReply: true, badReply, unavailable,
      async execute(call, signal) {
        // 只处理单字段追问。纠正后仍经过计划工具的参数、权限和业务校验。
        if (call.name === 'ask' && Object.keys(call.args).length === 1 &&
            typeof call.args.field === 'string' && Object.hasOwn(questions, call.args.field)) {
          if (fresh && !discussing.test(plain(text)) && multipleDays(text)) {
            await session.execute(call, signal);
            return { reply: { action: 'ask', text: questions.unsupported } };
          }
          if (context.onAsk) return session.execute({ name: 'planBooking', args: context.onAsk }, signal);
          const booking = fresh
            ? (call.args.field === 'unsupported' ? independentBooking(text, config, now) : undefined) ??
              partialNewPlan(text, config, now)
            : state?.pending
              ? pendingSupplement(state.pending, state.known ?? [], text, config, now)
              : undefined;
          if (booking) return session.execute({ name: 'planBooking', args: booking }, signal);
        }
        return session.execute(call, signal);
      },
    }, { send, signal, deadline });
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof DOMException && error.name === 'TimeoutError') return bookingError(new AgentLoopError('timeout'));
    return bookingError(error);
  }
}

/** 保留单轮候选作为独立回归入口。 */
export async function planReply(
  settings: AgentSettings, config: AgentConfig, raw: unknown,
  { send, reads, now = Date.now(), readPreferences, signal }: Pick<AgentOptions, 'send' | 'reads' | 'now' | 'readPreferences' | 'signal'>,
): Promise<AgentReply> {
  const text = currentText(raw);
  signal?.throwIfAborted();
  if (requiresTaskCardPrice(text)) return { action: 'ask', text: futurePrice };
  return runPlan(settings, config, text, now, { send, signal }, {
    explain: topic => ({ action: 'text', text: localAnswer(topic) }),
    async plan(proposed, cancel) {
      const checked = checkPlan(proposed, text, config, now, readPreferences);
      if (typeof checked === 'string') return { action: 'ask', text: checked };
      return executePlan(checked, config, now, reads, cancel);
    },
  });
}
