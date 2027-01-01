import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AgentLoopError } from '../../../core/loop.ts';
import { runForModel } from '../../../core/permission.ts';
import { SessionStore, sessionId } from '../../../core/session.ts';
import { conversationTopic, isFollowUp, type ChatHistory } from './conversation.ts';
import { checkMaxPrice } from './draft.ts';
import { explainPlan } from './planChat.ts';
import { executePlan } from './planExecution.ts';
import { ambiguousWindow, discussing, requiresTaskCardPrice, restartsPlan, singleEdit, windowChoice, type WindowPair } from './planGuard.ts';
import { currentText, runPlan } from './planner.ts';
import type { PlanField } from './planTools.ts';
import type { BookingPlan } from './planTypes.ts';
import { normalizeInterval } from './planTiming.ts';
import {
  absolutePrice, actionLimit, isPriceEdit, missingField, onlyView, priceChange,
  resolvePlan, restrictActions, updatePlan, type Missing, type SavedPlan,
} from './planUpdate.ts';
import { plain } from './preferences.ts';
import { bookingError, futurePrice, questions } from './prompt.ts';
import { readChange, rejectsClockRange } from './semantics.ts';
import type { AgentConfig, AgentOptions, AgentReply, AgentSettings, AskOption, BookingAction } from './types.ts';

type ClarifyWindow = {
  kind: 'windowAmbiguity';
  id: string;
  candidates: WindowPair;
  options: [AskOption, AskOption];
  delta?: Partial<BookingPlan>;
};

type PlanConversation = {
  stadiumId: number;
  lastActive: number;
  pending?: SavedPlan & { missing: Missing | 'maxPrice' };
  draft?: SavedPlan & { lastAction: BookingAction; selected?: string[] };
  clarify?: ClarifyWindow;
  /** 选时段期间的调价尚未核准。换时段也不能按原上限继续。 */
  needsPrice?: true;
  chat?: ChatHistory;
};

const ask = (text: string): AgentReply => ({ action: 'ask', text });
const withdrawn = '上一份方案已撤下，未提交。';

function currentPlan({ pending, draft, clarify }: PlanConversation): SavedPlan | undefined {
  if (pending || !draft) return pending;
  const plan = { ...draft.plan, ...clarify?.delta };
  return { plan, defaults: plan.usePreferences ? draft.defaults : undefined, reviewNote: draft.reviewNote };
}

/** 首轮用 pending 保存已知条件。改口只记与最后一次有效草稿不同的、已校验的值。 */
function waitForWindow(value: PlanConversation, saved: SavedPlan, candidates: WindowPair): AgentReply {
  const id = randomUUID();
  const option = (i: 0 | 1) => {
    const text = candidates[i].join('–');
    return { label: (i ? '晚上 ' : '上午 ') + text, text, choiceId: id + ':' + i };
  };
  const options: [AskOption, AskOption] = [option(0), option(1)];
  const clarify: ClarifyWindow = { kind: 'windowAmbiguity', id, candidates, options };
  if (value.pending || !value.draft) {
    value.pending = { ...saved, missing: 'window' };
  } else {
    const base = value.draft.plan;
    const keys = Object.keys({ ...base, ...saved.plan }) as (keyof BookingPlan)[];
    clarify.delta = Object.fromEntries(keys.filter(k => !isDeepStrictEqual(base[k], saved.plan[k])).map(k => [k, saved.plan[k]]));
  }
  value.clarify = clarify;
  if (value.needsPrice) return ask(absolutePrice);
  return { action: 'ask', text: '时段请确认：' + options[0].label + '，还是' + options[1].label + '？', options };
}

function selectedWindow(clarify: ClarifyWindow, text: string, choice: string | undefined, config: AgentConfig, now: number) {
  if (choice === undefined) return windowChoice(clarify.candidates, text, config, now);
  const i = clarify.options.findIndex(o => o.choiceId === choice && plain(o.text) === plain(text));
  return clarify.candidates[i];
}

function restrictCurrent(value: PlanConversation, limit: NonNullable<ReturnType<typeof actionLimit>>) {
  const { pending, draft, clarify } = value;
  const active = pending ?? draft;
  if (!active) return;
  const staged = clarify && currentPlan(value);
  active.plan = restrictActions(active.plan, limit);
  if (limit.preview) delete value.needsPrice;
  if (draft && !pending && (limit.preview || draft.lastAction !== 'preview' && limit[draft.lastAction]))
    draft.lastAction = 'preview';
  if (clarify && staged) {
    staged.plan = restrictActions(staged.plan, limit);
    return waitForWindow(value, staged, clarify.candidates);
  }
}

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
  windowAnswer?: [string, string],
): Promise<AgentReply> {
  if (restartsPlan(text)) {
    delete value.clarify;
    delete value.pending;
    delete value.draft;
    delete value.needsPrice;
  }
  const { pending, draft, chat, clarify } = value;
  const pendingField = pending?.missing === 'maxPrice' ? undefined : pending?.missing;
  const active = pending ?? draft;
  const prior = currentPlan(value);
  value.chat = undefined;

  async function finish(saved: SavedPlan, signal: AbortSignal, priceConfirmed = false): Promise<AgentReply> {
    const effective = resolvePlan(saved);
    const missing = missingField(effective);
    if (missing || (value.needsPrice && !priceConfirmed)) {
      delete value.clarify;
      if (priceConfirmed) delete value.needsPrice;
      value.pending = { ...saved, missing: missing ?? 'maxPrice' };
      if (!missing) return ask(absolutePrice);
      const { courts, courtsNeeded, excludeCourts } = effective;
      if (missing === 'courtsNeeded' && excludeCourts?.length && courts && courtsNeeded && courtsNeeded > courts.length)
        return ask(`你要 ${courtsNeeded} 块场，候选只剩 ${courts.length} 块（${courts.join('、')}）。请补充场号，或说明要改成几块。`);
      return ask(questions[missing]);
    }
    const result = await executePlan(effective, config, now, options.reads, signal);
    if ('params' in result) {
      delete value.clarify;
      delete value.pending;
      delete value.needsPrice;
      value.draft = { ...saved, lastAction: result.action, selected: result.inventory?.selected };
    }
    return result;
  }

  if (windowAnswer && prior)
    return runForModel(() => finish({ ...prior, plan: { ...prior.plan, window: windowAnswer } }, cancel));
  const action = pending ? pending.plan.mode : draft?.lastAction;
  if (requiresTaskCardPrice(text, action === 'watch' || action === 'release')) return ask(futurePrice);
  const limit = active && actionLimit(text);
  const price = priceChange(text, prior?.plan.maxPrice, !!(prior?.plan.cardMaxYuan || prior?.plan.needQuote), config);
  const directTopic = !limit && !price && (isFollowUp(text) ? chat?.topic : conversationTopic(text));
  if (directTopic) {
    const answer = await explainPlan(source, text, directTopic, chat, { ...options, deadline });
    value.chat = answer.chat;
    return answer.reply;
  }
  const intervalSeconds = limit || price ? undefined : intervalChange(text);
  if (intervalSeconds !== undefined) {
    if (pending || clarify || draft?.lastAction !== 'watch' ||
        (draft.plan.mode !== 'watch' && draft.plan.ifInsufficient !== 'watch')) return ask('当前没有可改间隔的捡漏草稿。已有任务请到任务列表核对。');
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
      resolved.courtsNeeded && pending.missing !== 'courtsNeeded' && 'courtsNeeded',
      resolved.mode && 'mode',
    ].filter(Boolean) as PlanField[]);
  })() : undefined;
  const rejectedWindow = rejectsClockRange(plain(text));
  const ambiguous = !prior?.plan.windows && !price && !rejectedWindow ? ambiguousWindow(text, config, now, !prior) : undefined;
  const local = typeof price === 'object' ? { operation: 'modify' as const, maxPrice: price.target }
    : ambiguous?.local ?? (prior && singleEdit(text, resolvePlan(prior), config, now, clarify?.candidates));
  const tasksOnly = onlyView(text)?.startsWith('任务');
  const settings = typeof source === 'function' ? source() : source;
  const reply = await runPlan(settings, config, text, now, { ...options, deadline }, {
    onAsk: local,
    async explain(topic) {
      if (tasksOnly) return { action: 'tasks' };
      if (limit || price) return ask(questions.action);
      const answer = await explainPlan(settings, text, topic, chat, { ...options, deadline });
      value.chat = answer.chat;
      return answer.reply;
    },
    async plan(patch, signal) {
      if (tasksOnly) return { action: 'tasks' };
      if (limit?.pause) return ask(withdrawn);
      if (rejectedWindow) return ask(questions.window);
      if (typeof price === 'string') return ask(price);
      const saved = updatePlan(prior, pending ? undefined : draft?.selected, patch, text, config, now,
        options.readPreferences, pending?.missing, { limit, price, local, deferWindow: !!ambiguous, waiting: !!clarify });
      if (typeof saved === 'string') return ask(saved);
      if (limit) saved.plan = restrictActions(saved.plan, limit);
      const priceConfirmed = !!price || patch.maxPrice !== undefined || patch.clearFields?.includes('maxPrice') === true;
      const candidates = ambiguous?.candidates ?? (!patch.window && !patch.windows && !local?.window ? clarify?.candidates : undefined);
      if (!candidates) return finish(saved, signal, priceConfirmed);
      if (priceConfirmed) delete value.needsPrice;
      return waitForWindow(value, saved, candidates);
    },
  }, { pending: pendingField, known, draft: !!draft || !!pending, selected: !pending && !!draft?.selected?.length, topic: chat?.topic });
  if (tasksOnly) return { action: 'tasks' };
  if (rejectedWindow && clarify && prior && !discussing.test(text) && !plain(text).includes('?') &&
      rejectsClockRange(plain(text), clarify.candidates)) {
    const plan = { ...prior.plan };
    delete plan.window;
    const defaults = prior.defaults && { courts: prior.defaults.courts, courtsNeeded: prior.defaults.courtsNeeded };
    delete value.clarify;
    value.pending = { ...prior, plan: limit ? restrictActions(plan, limit) : plan, defaults, missing: 'window' };
    return ask(questions.window);
  }
  // 视图和普通文字在网页上会保留旧卡。明确暂停时必须撤卡，即使模型走错分支。
  if (limit && active && !('params' in reply)) {
    const updated = restrictCurrent(value, limit);
    if (limit.pause) return ask(pendingField && !clarify ? questions[pendingField] : withdrawn);
    if (updated && reply.action === 'ask' && reply.options) return updated;
    if (reply.action !== 'ask') return ask(withdrawn);
  }
  if (typeof price === 'string') return ask(price);
  return reply;
}

/** 各会话按到达顺序处理，不依赖页面重发的历史恢复旧值。 */
export function createPlanAssistant({ now = Date.now }: { now?: () => number } = {}) {
  const ttlMs = 30 * 60_000;
  const sessions = new SessionStore<PlanConversation | undefined>({ now, ttlMs });
  // SessionStore 会刷新所有排队请求的活跃时间。无效按钮不能给原澄清续期。
  const current = (stored: PlanConversation | undefined, config: AgentConfig) =>
    stored?.stadiumId === config.stadiumId && (!stored.clarify || stored.lastActive + ttlMs > now()) ? stored : undefined;
  return {
    async reply(id: string, settings: Settings, config: AgentConfig, raw: unknown, options: AgentOptions): Promise<AgentReply> {
      const outcome = await sessions.run<AgentReply | { error: unknown }>(sessionId(id)!, async stored => {
        // 换馆立即作废旧馆条件。即使新馆请求随后中止，也不能重新使用旧馆的选项。
        if (stored && stored.stadiumId !== config.stadiumId) {
          delete stored.draft;
          delete stored.pending;
          delete stored.clarify;
          delete stored.needsPrice;
          delete stored.chat;
        }
        let previous = current(stored, config);
        let text: string | undefined;
        const deadline = AbortSignal.timeout(30_000);
        const { signal } = options;
        const cancel = signal ? AbortSignal.any([signal, deadline]) : deadline;
        // 即使模拟请求不响应 signal，也要释放队列。迟到结果只能改动本轮的局部副本。
        const stopped = Promise.withResolvers<never>();
        const stop = () => stopped.reject(cancel.reason);
        cancel.addEventListener('abort', stop, { once: true });
        try {
          text = currentText(raw);
          if (!previous && options.choice === undefined && Array.isArray(raw) && raw.length > 1) {
            return { value: undefined, result: ask('上一份对话已失效，请点“新对话”后重新说明订场条件。') };
          }
          // 选择和消费在同一会话队列内完成。旧按钮即使时段文字仍合法，也不能落到普通改期。
          const time = options.now ?? now();
          const windowAnswer = previous?.clarify?.kind === 'windowAmbiguity'
            ? selectedWindow(previous.clarify, text, options.choice, config, time) : undefined;
          if (options.choice !== undefined && (!windowAnswer || previous?.needsPrice)) {
            const hint = previous?.needsPrice ? '请先说明新的整单原价上限。' : '请直接输入时段或核对当前条件。';
            return { value: previous, result: ask('选项已过期，' + hint) };
          }
          // 只给本轮的回退副本加限制。模型故障也不能重用旧上限；用户停止时仍保留原会话。
          if (previous?.clarify && !previous.needsPrice && !windowAnswer && isPriceEdit(text, currentPlan(previous)?.plan))
            previous = { ...previous, needsPrice: true };
          const value: PlanConversation = { ...structuredClone(previous), stadiumId: config.stadiumId, lastActive: now() };
          const turn = respond(value, text, settings, config, options, time, deadline, cancel, windowAnswer);
          const result = await Promise.race([turn, stopped.promise]);
          cancel.throwIfAborted();
          return { value: structuredClone(value), result };
        } catch (error) {
          signal?.throwIfAborted();
          // 仅在旧会话副本上应用用户原话里的限制。模型失败时不采纳本轮输出，换馆失败也不恢复旧馆。
          const limit = previous && text && options.choice === undefined && actionLimit(text);
          const value = limit ? structuredClone(previous) : previous;
          if (limit && value) restrictCurrent(value, limit);
          return { value, result: { error: deadline.aborted ? new AgentLoopError('timeout') : error } };
        } finally {
          cancel.removeEventListener('abort', stop);
        }
      }, options.signal);
      if ('error' in outcome) return bookingError(outcome.error);
      return outcome;
    },

    async editMaxPrice(id: string, config: AgentConfig, maxPrice: unknown): Promise<void> {
      const error = await sessions.run(sessionId(id)!, async previous => {
        const value = structuredClone(current(previous, config));
        try {
          checkMaxPrice(maxPrice, config);
        } catch (error) {
          if (value?.clarify) value.needsPrice = true;
          return { value, result: error };
        }
        if (value?.draft && !value.pending) {
          value.draft.plan.maxPrice = maxPrice;
          delete value.clarify;
          delete value.needsPrice;
        }
        return { value, result: undefined };
      });
      if (error) throw error;
    },

    async clear(id: string): Promise<void> {
      return sessions.run(sessionId(id)!, async () => ({ value: undefined, result: undefined }));
    },
  };
}
