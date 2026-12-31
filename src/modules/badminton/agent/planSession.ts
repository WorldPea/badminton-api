import { AgentLoopError } from '../../../core/loop.ts';
import { SessionStore, sessionId } from '../../../core/session.ts';
import { conversationTopic, isFollowUp, type ChatHistory } from './conversation.ts';
import { checkMaxPrice } from './draft.ts';
import { explainPlan } from './planChat.ts';
import { executePlan } from './planExecution.ts';
import { onlyLook, requiresTaskCardPrice } from './planGuard.ts';
import { currentText, runPlan } from './planner.ts';
import type { PlanField } from './planTools.ts';
import { normalizeInterval } from './planTiming.ts';
import { missingField, preview, resolvePlan, updatePlan, type Missing, type SavedPlan } from './planUpdate.ts';
import { bookingError, futurePrice, questions } from './prompt.ts';
import { readChange } from './semantics.ts';
import type { AgentConfig, AgentOptions, AgentReply, AgentSettings, BookingAction } from './types.ts';

type PlanConversation = {
  stadiumId: number;
  pending?: SavedPlan & { missing: Missing };
  draft?: SavedPlan & { lastAction: BookingAction; selected?: string[] };
  chat?: ChatHistory;
};

const ask = (text: string): AgentReply => ({ action: 'ask', text });

/** 只改捡漏间隔时重制当前卡片。原计划的条件分支仍用于下一次选场。 */
function intervalChange(text: string) {
  if (!/秒|分钟/.test(text)) return;
  const change = readChange(normalizeInterval(text), {}, false, false);
  if (change.complete && change.fields.size === 1 && !change.actions.has('release') &&
      !change.actions.has('book') && !change.actions.has('preview')) return change.values.intervalSeconds;
}

type Settings = AgentSettings | (() => AgentSettings);

async function respond(
  value: PlanConversation, text: string, source: Settings, config: AgentConfig,
  options: AgentOptions, now: number, deadline: AbortSignal, cancel: AbortSignal,
): Promise<AgentReply> {
  const { pending, draft, chat } = value;
  const prior = pending ?? draft;
  value.chat = undefined;
  const action = pending ? pending.plan.mode : draft?.lastAction;
  if (requiresTaskCardPrice(text, action === 'watch' || action === 'release')) return ask(futurePrice);
  const directTopic = isFollowUp(text) ? chat?.topic : conversationTopic(text);
  if (directTopic) {
    const answer = await explainPlan(source, text, directTopic, chat, { ...options, deadline });
    value.chat = answer.chat;
    return answer.reply;
  }
  const intervalSeconds = intervalChange(text);
  if (intervalSeconds !== undefined) {
    if (pending || draft?.lastAction !== 'watch') return ask('当前没有可改间隔的捡漏草稿。已挂任务请到任务列表核对。');
    const plan = { ...draft.plan, intervalSeconds };
    const reply = await executePlan({ ...resolvePlan({ ...draft, plan }), mode: 'watch' }, config, now, options.reads, cancel);
    if (reply.action === 'watch') value.draft = { ...draft, plan };
    return reply;
  }

  const known: PlanField[] | undefined = pending ? (() => {
    const resolved = resolvePlan(pending);
    return ([
      resolved.date && 'date',
      (resolved.window || resolved.windows?.length) && 'window',
      resolved.courts?.length && 'courts',
      resolved.courtsNeeded && 'courtsNeeded',
      resolved.mode && 'mode',
    ].filter(Boolean) as PlanField[]);
  })() : undefined;
  const settings = typeof source === 'function' ? source() : source;
  const reply = await runPlan(settings, config, text, now, { ...options, deadline }, {
    async explain(topic) {
      const answer = await explainPlan(settings, text, topic, chat, { ...options, deadline });
      value.chat = answer.chat;
      return answer.reply;
    },
    async plan(patch, signal) {
      const saved = updatePlan(prior, pending ? undefined : draft?.selected, patch, text, config, now,
        options.readPreferences, pending?.missing);
      if (typeof saved === 'string') return ask(saved);
      const effective = resolvePlan(saved);
      const missing = missingField(effective);
      if (missing) {
        value.pending = { ...saved, missing };
        return ask(questions[missing]);
      }
      const result = await executePlan(effective, config, now, options.reads, signal);
      if ('params' in result) {
        value.pending = undefined;
        value.draft = { ...saved, lastAction: result.action, selected: result.inventory?.selected };
      }
      return result;
    },
  }, { pending: pending?.missing, known, draft: !!draft, selected: !pending && !!draft?.selected?.length, topic: chat?.topic });
  // 追问未产生新方案，但明确的只查要求仍然有效。
  if (reply.action === 'ask' && onlyLook.test(text.replace(/\s/g, ''))) {
    if (value.pending) value.pending = { ...value.pending, plan: preview(value.pending.plan) };
    else if (value.draft) value.draft = { ...value.draft, plan: preview(value.draft.plan), lastAction: 'preview' };
  }
  return reply;
}

/** 各会话按到达顺序处理，不依赖页面重发的历史恢复旧值。 */
export function createPlanAssistant({ now = Date.now }: { now?: () => number } = {}) {
  const sessions = new SessionStore<PlanConversation | undefined>({ now });
  return {
    async reply(id: string, settings: Settings, config: AgentConfig, raw: unknown, options: AgentOptions): Promise<AgentReply> {
      const text = currentText(raw);
      return sessions.run(sessionId(id)!, async previous => {
        if (!previous && Array.isArray(raw) && raw.length > 1) {
          return { value: undefined, result: ask('上一份对话已失效，请点“新对话”后重新说明订场条件。') };
        }
        // 换馆立即失效，即使新一轮失败，队列保留的旧对象也不能再恢复条件。
        if (previous && previous.stadiumId !== config.stadiumId) {
          delete previous.draft;
          delete previous.pending;
          delete previous.chat;
        }
        const value: PlanConversation = { ...previous, stadiumId: config.stadiumId };
        const deadline = AbortSignal.timeout(30_000);
        const { signal } = options;
        const cancel = signal ? AbortSignal.any([signal, deadline]) : deadline;
        // 即使模拟请求不响应 signal，也要释放队列。迟到结果只能改动本轮的局部副本。
        const stopped = Promise.withResolvers<never>();
        const stop = () => stopped.reject(cancel.reason);
        cancel.addEventListener('abort', stop, { once: true });
        try {
          const turn = respond(value, text, settings, config, options, options.now ?? now(), deadline, cancel);
          const result = await Promise.race([turn, stopped.promise]);
          cancel.throwIfAborted();
          return { value: structuredClone(value), result };
        } catch (error) {
          signal?.throwIfAborted();
          if (deadline.aborted) return bookingError(new AgentLoopError('timeout'));
          throw error;
        } finally {
          cancel.removeEventListener('abort', stop);
        }
      }, options.signal);
    },

    async editMaxPrice(id: string, config: AgentConfig, maxPrice: unknown): Promise<void> {
      checkMaxPrice(maxPrice, config);
      return sessions.run(sessionId(id)!, async previous => {
        const value = previous?.stadiumId === config.stadiumId ? structuredClone(previous) : undefined;
        if (value?.draft && !value.pending) value.draft.plan.maxPrice = maxPrice;
        return { value, result: undefined };
      });
    },

    async clear(id: string): Promise<void> {
      return sessions.run(sessionId(id)!, async () => ({ value: undefined, result: undefined }));
    },
  };
}
