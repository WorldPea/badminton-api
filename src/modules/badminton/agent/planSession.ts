import { randomUUID } from 'node:crypto';
import { AgentLoopError } from '../../../core/loop.ts';
import { runForModel } from '../../../core/permission.ts';
import { SessionStore, sessionId } from '../../../core/session.ts';
import { conversationTopic, isFollowUp, type ChatHistory } from './conversation.ts';
import { checkMaxPrice, validCourts, validDate, validWindow } from './draft.ts';
import { explainPlan } from './planChat.ts';
import { executePlan } from './planExecution.ts';
import { ambiguousWindow, discussing, requiresTaskCardPrice, restartsPlan, singleEdit, windowChoice, type WindowPair } from './planGuard.ts';
import { conditionFields, memoryCommand } from './planMemory.ts';
import { currentText, runPlan } from './planner.ts';
import type { PlanField } from './planTools.ts';
import { normalizeInterval } from './planTiming.ts';
import {
  absolutePrice, actionLimit, isPriceEdit, missingField, onlyView, priceChange,
  preview, resolvePlan, restrictActions, updatePlan, withoutPreferences, type Missing, type SavedPlan,
} from './planUpdate.ts';
import { fitWindow, plain, readCourts, takeExclusions, usesPreferences } from './preferences.ts';
import { bookingError, futurePrice, questions } from './prompt.ts';
import { readChange, rejectsClockRange } from './semantics.ts';
import type { AgentConfig, AgentOptions, AgentReads, AgentReply, AgentSettings, AskOption, BookingDraft, SessionScope } from './types.ts';

type ClarifyWindow = {
  kind: 'windowAmbiguity';
  id: string;
  candidates: WindowPair;
  options: [AskOption, AskOption];
};

type PlanConversation = {
  stadiumId: number;
  lastActive: number;
  scope?: string;
  latest?: SavedPlan;
  missing?: Missing | 'maxPrice';
  changed?: string[];
  draft?: Pick<BookingDraft, 'action' | 'params' | 'expiresAt' | 'revision'> & { selected?: string[] };
  clarify?: ClarifyWindow;
  /** 选时段期间的调价尚未核准。换时段也不能按原上限继续。 */
  needsPrice?: true;
  chat?: ChatHistory;
};

type EpisodeInput = { date: string; window: [string, string]; courts: string[]; context?: string };

/** 新日期和实订场次由页面核对，历史记录无权提供金额、操作或任务参数。 */
function episodePlan(previous: PlanConversation | undefined, input: EpisodeInput): SavedPlan | string {
  if (!input || Object.keys(input).some(k => !['date', 'window', 'courts', 'context'].includes(k)) ||
      !validDate(input.date) || !validWindow(input.window) || !validCourts(input.courts) || input.courts.length > 4)
    return '参考的日期或实订场次无效，请重新核对。';
  if (previous?.needsPrice || previous?.missing === 'maxPrice') return absolutePrice;
  if (previous?.clarify || previous?.latest?.reviewNote) return '请先确认当前日期和时段，再参考实订经历。';
  const { date, window, courts } = input;
  const latest = previous?.latest;
  if (latest?.plan.date && date !== latest.plan.date) return '该日期与本次需求不同，请先明确改期或新建对话。';
  const prior = latest && resolvePlan({ ...latest, plan: { ...latest.plan, date } });
  if (!fitWindow(window, latest?.period) || prior?.windows?.length || (prior?.window && prior.window.join() !== window.join()))
    return '实订时段与本次要求不一致，请先核对时段。';
  if (prior?.courtsNeeded && prior.courtsNeeded !== courts.length)
    return '实订块数与本次要求不同，未调整本次块数。';
  const excluded = prior?.excludeCourts ?? [];
  if (courts.some(c => excluded.includes(c) || excluded.includes(c[0] + '区') || (prior?.courts && !prior.courts.includes(c))))
    return '实订场地超出本次候选范围或已被排除，未更改本次名单。';
  return { plan: {
    operation: 'new', mode: 'preview', date, window, courtsNeeded: courts.length,
    courts: prior?.courts?.filter(c => courts.includes(c)) ?? courts, excludeCourts: prior?.excludeCourts,
    maxPrice: prior?.maxPrice, cardMaxYuan: prior?.cardMaxYuan, cardStrict: prior?.cardStrict, needQuote: prior?.needQuote,
  } };
}

const ask = (text: string): AgentReply => ({ action: 'ask', text });
const withdrawn = '上一份方案已撤下，未提交。';

const fieldsOf = (value?: PlanConversation) => conditionFields(value?.latest, !!value?.clarify, !!value?.needsPrice);
const summaryOf = (value: PlanConversation) => Object.values(fieldsOf(value)).join(' · ');

function finalizeChanges(previous: PlanConversation | undefined, value: PlanConversation) {
  // 未核准时旧上限不能再充当下一次相对调价的基准。
  if (value.needsPrice && value.latest) delete value.latest.plan.maxPrice;
  const before = fieldsOf(previous);
  const after = fieldsOf(value);
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(k => before[k] !== after[k]);
  if (changed.length) value.changed = changed;
}

function nextQuestion(value: PlanConversation) {
  const { missing, latest } = value;
  if (!missing || missing === 'maxPrice') return absolutePrice;
  if (missing === 'courtsNeeded' && latest) {
    const { courts, courtsNeeded, excludeCourts } = resolvePlan(latest);
    if (excludeCourts?.length && courts && courtsNeeded && courtsNeeded > courts.length)
      return `你要 ${courtsNeeded} 块场，候选只剩 ${courts.length} 块（${courts.join('、')}）。请补充场号，或说明要改成几块。`;
  }
  return questions[missing];
}

function reset(value: PlanConversation) {
  delete value.clarify;
  delete value.latest;
  delete value.draft;
  delete value.missing;
  delete value.needsPrice;
  delete value.changed;
  delete value.chat;
}

/** 已核实的用户需求独立于最近的试算结果，新需求不能继续引用旧命中。 */
function remember(value: PlanConversation, saved: SavedPlan, missing?: PlanConversation['missing']) {
  value.latest = saved;
  value.missing = missing;
  delete value.clarify;
  delete value.draft;
}

function waitForWindow(value: PlanConversation, saved: SavedPlan, candidates: WindowPair): AgentReply {
  const id = randomUUID();
  const option = (i: 0 | 1) => {
    const text = candidates[i].join('–');
    return { label: (i ? '晚上 ' : '上午 ') + text, text, choiceId: id + ':' + i };
  };
  const options: [AskOption, AskOption] = [option(0), option(1)];
  const plan = { ...saved.plan };
  delete plan.window;
  remember(value, { ...saved, plan }, 'window');
  value.clarify = { kind: 'windowAmbiguity', id, candidates, options };
  if (value.needsPrice) return ask(absolutePrice);
  return { action: 'ask', text: '时段请确认：' + options[0].label + '，还是' + options[1].label + '？', options };
}

function selectedWindow(clarify: ClarifyWindow, text: string, choice: string | undefined, config: AgentConfig, now: number) {
  if (choice === undefined) return windowChoice(clarify.candidates, text, config, now);
  const i = clarify.options.findIndex(o => o.choiceId === choice && plain(o.text) === plain(text));
  return clarify.candidates[i];
}

function restrictCurrent(value: PlanConversation, limit: NonNullable<ReturnType<typeof actionLimit>>) {
  const { latest, clarify } = value;
  if (!latest) return;
  latest.plan = restrictActions(latest.plan, limit);
  delete value.draft;
  if (clarify) return waitForWindow(value, latest, clarify.candidates);
}

/** 只采纳能直接从原话核实的排除，不从模型失败的返回值提取任何条件。 */
function restrictCourts(value: PlanConversation, text: string, history = false) {
  const { latest, clarify } = value;
  if (!latest || discussing.test(text) || /[?]|不要改|别改|不是|没说/.test(plain(text))) return;
  const { excluded, text: rest } = takeExclusions(text);
  const current = resolvePlan(latest).courts;
  const only = history && /^(?:这次|本次)?(?:只要|只选|仅限)\s?[ABV]/i.test(rest.trim()) ? readCourts(rest) : undefined;
  if (only?.zones.length && !only.typed.length) {
    for (const zone of ['A','B','V']) if (!only.zones.includes(zone)) excluded.push(zone + '区');
  }
  const list = only && !only.zones.length && !only.doubtful.length && validCourts(only.typed) ? only.typed : undefined;
  if (!list && (!excluded.length || (!only && /[ABV]\s?(?:区|\d)/i.test(rest)))) return;
  if (history) {
    if (!excluded.every(c => /^[ABV]区$/.test(c) || validCourts([c]))) return;
  } else if (!current || !excluded.every(c => current.some(x => c === x || c === x[0] + '区'))) return;
  const plan = { ...latest.plan, excludeCourts: [...new Set([...(latest.plan.excludeCourts ?? []), ...excluded])] };
  if (list) plan.courts = (current ?? list).filter(c => list.includes(c));
  if (plan.courts) plan.courts = plan.courts.filter(c => !plan.excludeCourts.includes(c) && !plan.excludeCourts.includes(c[0] + '区'));
  const saved = { ...latest, plan };
  if (clarify) return waitForWindow(value, saved, clarify.candidates);
  remember(value, saved, missingField(resolvePlan(saved)));
}

const cancelHabits = (text: string) =>
  /^(?:请|帮我)?(?:这次|本次|这回)?(?:先|暂时)?(?:不按|别按|不要按|别用|不用|不要用|忽略|撤销|取消|跳过|停用|禁用)(?:我的)?(?:老规矩|常用条件|常用习惯|习惯|偏好|默认设置)[了吧。!]*$/.test(plain(text).replace(/\s/g, ''));

const habitsOnly = (text: string) => usesPreferences(text) &&
  /^(?:(?:其[他它余]|剩下)的?)?按照?(?:我的)?(?:(?:(?:常用|平时)的?)?习惯|老规矩|常用配置|平时那样)[吧。!]*$/.test(plain(text).replace(/\s/g, ''));

function dropHabits(value: PlanConversation, prior: SavedPlan) {
  const saved = withoutPreferences(prior);
  if (value.clarify) return waitForWindow(value, saved, value.clarify.candidates);
  remember(value, saved, missingField(resolvePlan(saved)));
  return ask(value.missing ? nextQuestion(value) : '本次已停用习惯，可重新试算。');
}

function rejectCurrentWindow(value: PlanConversation, text: string) {
  const { latest, clarify } = value;
  const message = plain(text);
  if (!latest || discussing.test(message) || /[?]|不要改|别改|不是|没说/.test(message)) return false;
  const resolved = resolvePlan(latest);
  const windows = clarify?.candidates ?? resolved.windows ?? (resolved.window ? [resolved.window] : []);
  if (!rejectsClockRange(message, windows)) return false;
  const plan = { ...latest.plan };
  delete plan.window;
  delete plan.windows;
  const remaining = resolved.windows?.filter(w => !rejectsClockRange(message, [w]));
  if (remaining?.length === 1) plan.window = remaining[0];
  else if (remaining?.length) plan.windows = remaining;
  const defaults = latest.defaults && { courts: latest.defaults.courts, courtsNeeded: latest.defaults.courtsNeeded };
  // 明确拒绝了所有时段后，必须先重述时段，不能由习惯或历史实订自动补回。
  const saved: SavedPlan = { ...latest, plan, defaults, period: remaining?.length ? latest.period : 'explicit' };
  remember(value, saved, missingField(resolvePlan(saved)));
  return remaining?.length ? '已保留时段 ' + remaining.map(w => w.join('–')).join(' 或 ') + '，可重新试算。' : questions.window;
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
  onRead: () => void, windowAnswer?: [string, string],
): Promise<AgentReply> {
  const command = memoryCommand(text);
  if (command === 'clear') {
    reset(value);
    return ask('本次订场条件已清空，已有任务和订单不受影响。');
  }
  if (restartsPlan(text)) reset(value);
  const { latest: prior, draft, chat, clarify, missing: pending } = value;
  const pendingField = pending === 'maxPrice' ? undefined : pending;
  value.chat = undefined;
  if (cancelHabits(text)) return prior?.plan.usePreferences ? dropHabits(value, prior)
    : { action: 'text', text: '本次没有启用常用条件，长期习惯未修改。' };
  if (command === 'show' || command === 'changes') {
    if (!prior) return { action: 'text', text: '当前没有已记住的订场条件。' };
    const fields = fieldsOf(value);
    const content = command === 'show' ? summaryOf(value)
      : (value.changed ?? []).map(k => fields[k] ?? '已清除' + k).join(' · ');
    return { action: 'text', text: (command === 'show' ? '本次条件：' : '最近改动：') + content };
  }

  async function finish(saved: SavedPlan, signal: AbortSignal, priceConfirmed = false): Promise<AgentReply> {
    const effective = resolvePlan(saved);
    const missing = missingField(effective);
    if (missing || (value.needsPrice && !priceConfirmed)) {
      if (priceConfirmed) delete value.needsPrice;
      remember(value, saved, missing ?? 'maxPrice');
      return ask(nextQuestion(value));
    }
    const result = await executePlan(effective, config, now, {
      ...options.reads,
      // 已通过原话、时段和金额校验。即使库存或报价读取失败，也不退回旧条件。
      matrix: date => {
        remember(value, saved);
        delete value.needsPrice;
        onRead();
        return options.reads.matrix(date);
      },
    }, signal);
    if ('params' in result) {
      remember(value, saved);
      delete value.needsPrice;
      const { action, params, expiresAt, inventory } = result;
      value.draft = { action, params, expiresAt, selected: inventory?.selected };
    }
    return result;
  }

  if (windowAnswer && prior)
    return runForModel(() => finish({ ...prior, plan: { ...prior.plan, window: windowAnswer } }, cancel));
  if (command === 'preview') {
    if (!prior) return ask('当前没有可重查的订场条件，请先说明需求。');
    const saved = { ...prior, plan: preview(prior.plan) };
    if (clarify) return waitForWindow(value, saved, clarify.candidates);
    return runForModel(() => finish(saved, cancel));
  }
  const action = draft?.action ?? prior?.plan.mode;
  if (requiresTaskCardPrice(text, action === 'watch' || action === 'release')) return ask(futurePrice);
  const limit = prior && actionLimit(text);
  const { text: remainder, excluded } = takeExclusions(plain(text));
  const adjusted = excluded.length && prior && excluded.every(c => resolvePlan(prior).courts?.includes(c))
    ? remainder.replace(/^[\s,了]+|[\s,了]+$/g, '') : text;
  const price = priceChange(adjusted, prior?.plan.maxPrice, !!(prior?.plan.cardMaxYuan || prior?.plan.needQuote), config);
  const directTopic = !limit && !price && (isFollowUp(text) ? chat?.topic : conversationTopic(text));
  if (directTopic) {
    const answer = await explainPlan(source, text, directTopic, chat, { ...options, deadline });
    value.chat = answer.chat;
    return answer.reply;
  }
  const intervalSeconds = limit || price ? undefined : intervalChange(text);
  if (intervalSeconds !== undefined) {
    if (!prior || pending || clarify || draft?.action !== 'watch' ||
        (prior.plan.mode !== 'watch' && prior.plan.ifInsufficient !== 'watch')) return ask('当前没有可改间隔的捡漏草稿。已有任务请到任务列表核对。');
    const plan = { ...prior.plan, intervalSeconds };
    const reply = await executePlan({ ...resolvePlan({ ...prior, plan }), mode: 'watch' }, config, now, options.reads, cancel);
    if (reply.action === 'watch') {
      remember(value, { ...prior, plan });
      value.draft = reply;
    }
    return reply;
  }

  const known: PlanField[] | undefined = pending && prior ? (() => {
    const resolved = resolvePlan(prior);
    return ([
      resolved.date && 'date',
      !clarify && (resolved.window || resolved.windows?.length) && 'window',
      resolved.courts?.length && 'courts',
      resolved.courtsNeeded && pending !== 'courtsNeeded' && 'courtsNeeded',
      resolved.mode && 'mode',
    ].filter(Boolean) as PlanField[]);
  })() : undefined;
  const rejectedWindow = rejectsClockRange(plain(text));
  const ambiguous = !prior?.plan.windows && !price && !rejectedWindow ? ambiguousWindow(text, config, now, !prior) : undefined;
  const local = typeof price === 'object' ? { operation: 'modify' as const, maxPrice: price.target, ...(excluded.length ? { excludeCourts: excluded } : {}) }
    : habitsOnly(text) ? { operation: prior ? 'modify' as const : 'new' as const, usePreferences: true }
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
        options.readPreferences, pending, { limit, price, local, deferWindow: !!ambiguous, waiting: !!clarify });
      if (typeof saved === 'string') return ask(saved);
      if (limit) saved.plan = restrictActions(saved.plan, limit);
      const priceConfirmed = !!price || patch.maxPrice !== undefined || patch.clearFields?.includes('maxPrice') === true;
      const candidates = ambiguous?.candidates ?? (!patch.window && !patch.windows && !local?.window ? clarify?.candidates : undefined);
      if (!candidates) return finish(saved, signal, priceConfirmed);
      if (priceConfirmed) delete value.needsPrice;
      return waitForWindow(value, saved, candidates);
    },
  }, { pending: pendingField, known, draft: !!prior, selected: !pending && !!draft?.selected?.length, topic: chat?.topic });
  if (tasksOnly) return { action: 'tasks' };
  const removed = rejectedWindow && rejectCurrentWindow(value, text);
  if (removed) {
    if (limit) restrictCurrent(value, limit);
    restrictCourts(value, text);
    return ask(removed);
  }
  // 视图和普通文字在网页上会保留旧卡。明确暂停时必须撤卡，即使模型走错分支。
  if (prior && value.latest === prior && excluded.length && !('params' in reply)) {
    restrictCourts(value, text);
    if (value.latest !== prior && reply.action !== 'ask' && !limit) return ask('已保留场地排除项，请核对其他条件。');
  }
  if (limit && prior && !('params' in reply)) {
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
  const expired = '上一份对话已失效，请点“新对话”后重新说明订场条件。';
  // 改口会写入新的会话副本。绑定副本而非仅比较时间，以免同一毫秒内的修改漏检。
  const contexts = new WeakMap<PlanConversation, string>();
  function contextOf(value?: PlanConversation) {
    if (!value) return 'new';
    const context = contexts.get(value) ?? randomUUID();
    contexts.set(value, context);
    return context;
  }
  // 读恢复状态、核对方案和点击旧按钮都不算用户继续了对话。
  function current(stored: PlanConversation | undefined, config: AgentConfig, scope?: SessionScope) {
    if (!stored) return;
    if (stored.stadiumId === config.stadiumId && stored.scope === scope?.key &&
        stored.lastActive + ttlMs > now() && (!scope || scope.active())) return stored;
    // 换馆、换账号即撤销旧状态，即使随后主动停止也不能复活。
    reset(stored);
  }
  return {
    async getEpisodeContext(id: string, config: AgentConfig, scope: SessionScope): Promise<string> {
      return sessions.run(sessionId(id)!, async stored => {
        if (!scope.canRestore || !scope.active()) throw new Error(expired);
        const value = current(stored, config, scope);
        return { value, result: contextOf(value) };
      });
    },

    async previewEpisode(id: string, config: AgentConfig, scope: SessionScope, input: EpisodeInput,
      reads: AgentReads, signal?: AbortSignal): Promise<AgentReply> {
      const outcome = await sessions.run<AgentReply | { error: Error }>(sessionId(id)!, async stored => {
        const previous = current(stored, config, scope);
        if (!scope.canRestore || !scope.active() || (stored && !previous))
          return { value: undefined, result: ask(expired) };
        if (input?.context !== undefined && input.context !== contextOf(previous))
          return { value: previous, result: ask('本次订场条件已变化，请重新选择并核对实订经历。') };
        const time = now();
        if (previous?.draft && previous.draft.expiresAt <= time)
          return { value: previous, result: ask('本次方案已过期，请先重新核对订场条件。') };
        const saved = episodePlan(previous, input);
        if (typeof saved === 'string') return { value: previous, result: ask(saved) };
        const value: PlanConversation = { stadiumId: config.stadiumId, scope: scope.key, lastActive: time, latest: saved };
        const deadline = AbortSignal.timeout(30_000);
        const cancel = signal ? AbortSignal.any([signal, deadline]) : deadline;
        let result: AgentReply | { error: Error };
        try {
          const reply = await runForModel(() => executePlan(resolvePlan(saved), config, time, {
            matrix: date => reads.matrix(date),
            quote: (date, cells) => {
              if (!scope.active()) throw new Error(expired);
              return reads.quote(date, cells);
            },
          }, cancel));
          cancel.throwIfAborted();
          if (reply.action !== 'preview') return { value: previous, result: reply.action === 'ask' ? reply : ask('请重新核对本次试算条件。') };
          value.draft = { action: 'preview', params: reply.params, expiresAt: reply.expiresAt, selected: reply.inventory?.selected };
          result = reply;
        } catch {
          signal?.throwIfAborted();
          result = { error: new Error('未能确认场次或卡价，已保留本次试算条件。请核对登录态和本人订单。未提交任何操作。') };
        }
        if (!scope.active()) return { value: undefined, result: ask(expired) };
        value.lastActive = now();
        finalizeChanges(previous, value);
        return { value: structuredClone(value), result };
      }, signal);
      if ('error' in outcome) throw outcome.error;
      return outcome;
    },

    /** 本次限制与习惯、经历混在一起时只收紧需求，不沿用旧卡或新增动作。 */
    async separateMemory(id: string, config: AgentConfig, scope: SessionScope, text: string, signal?: AbortSignal,
      historyHint?: string) {
      return sessions.run<AgentReply>(sessionId(id)!, async stored => {
        const hint = historyHint ?? '请把本次要求和长期习惯分开说明。没有保存习惯。';
        const previous = current(stored, config, scope);
        if (!previous?.latest && !historyHint) return { value: previous, result: { action: 'text', text: hint } };
        const value: PlanConversation = structuredClone(previous) ?? { stadiumId: config.stadiumId, scope: scope.key, lastActive: now() };
        value.latest ??= { plan: { operation: 'new' } };
        if (isPriceEdit(text, value.latest.plan)) value.needsPrice = true;
        for (const part of plain(text).split(/[,。;!\n]/)) {
          if (cancelHabits(part) && value.latest.plan.usePreferences) dropHabits(value, value.latest);
          rejectCurrentWindow(value, part);
          restrictCourts(value, part, !!historyHint);
        }
        if (!previous?.latest && !value.missing && !value.needsPrice) return { value: previous, result: { action: 'text', text: hint } };
        restrictCurrent(value, { preview: true });
        value.lastActive = now();
        delete value.chat;
        finalizeChanges(stored, value);
        const note = value.needsPrice ? '请重新说明本次原价上限。' : '';
        return { value, result: { action: 'ask', summary: summaryOf(value), text: hint + '本次仅保留试算。' + note } };
      }, signal);
    },

    async reply(id: string, settings: Settings, config: AgentConfig, raw: unknown, options: AgentOptions): Promise<AgentReply> {
      const outcome = await sessions.run<AgentReply | { error: unknown }>(sessionId(id)!, async stored => {
        const { scope } = options;
        let previous = current(stored, config, scope);
        let checked: PlanConversation | undefined;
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
          if ((scope && !scope.active()) || (!previous && options.choice === undefined && Array.isArray(raw) && raw.length > 1)) {
            return { value: undefined, result: ask(expired) };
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
          if (previous?.clarify && !previous.needsPrice && !windowAnswer && isPriceEdit(text, previous.latest?.plan))
            previous = { ...previous, needsPrice: true };
          const value: PlanConversation = { ...structuredClone(previous), stadiumId: config.stadiumId, scope: scope?.key, lastActive: now() };
          const turn = respond(value, text, settings, config, options, time, deadline, cancel,
            () => { checked = structuredClone(value); }, windowAnswer);
          const result = await Promise.race([turn, stopped.promise]);
          cancel.throwIfAborted();
          if (scope && !scope.active()) return { value: undefined, result: ask(expired) };
          finalizeChanges(stored, value);
          value.lastActive = now();
          if (result.action === 'ask') {
            if (value.draft) delete value.draft.revision;
            if (scope && value.latest) result.summary = summaryOf(value);
            if (memoryCommand(text) === 'clear') {
              result.cleared = true;
              return { value: undefined, result };
            }
          }
          if (scope && value.draft && 'params' in result && result.action !== 'preview')
            result.revision = value.draft.revision = randomUUID();
          return { value: structuredClone(value), result };
        } catch (error) {
          signal?.throwIfAborted();
          if (scope && !scope.active()) return { value: undefined, result: ask(expired) };
          // 只在确实到达查场步骤后采用新需求。模型异常或非法参数仅能收紧旧条件。
          const value = checked ?? structuredClone(previous);
          if (value) {
            if (value.draft) delete value.draft.revision;
            if (!checked && text && options.choice === undefined) {
              if (restartsPlan(text)) reset(value);
              rejectCurrentWindow(value, text);
              const limit = actionLimit(text);
              if (limit) restrictCurrent(value, limit);
              restrictCourts(value, text);
            }
            finalizeChanges(stored, value);
          }
          const failure = checked
            ? new Error((deadline.aborted ? '查询超时。' : '未能确认完整场次或卡价，请先核对登录态、本人订单及场次矩阵。') +
              '已保留本次条件，可说“重新试算”。未提交任何操作。')
            : deadline.aborted ? new AgentLoopError('timeout') : error;
          return { value, result: { error: failure } };
        } finally {
          cancel.removeEventListener('abort', stop);
        }
      }, options.signal);
      if ('error' in outcome) return bookingError(outcome.error);
      return outcome;
    },

    async editMaxPrice(id: string, config: AgentConfig, maxPrice: unknown, scope?: SessionScope, revision?: string): Promise<void> {
      const error = await sessions.run(sessionId(id)!, async previous => {
        const value = structuredClone(current(previous, config, scope));
        if (!value?.latest || (revision !== undefined && value.draft?.revision !== revision))
          return { value, result: new Error(expired) };
        try {
          if (maxPrice === null) delete value.latest.plan.maxPrice;
          else {
            checkMaxPrice(maxPrice, config);
            value.latest.plan.maxPrice = maxPrice;
          }
        } catch (error) {
          if (value.clarify) {
            value.needsPrice = true;
            delete value.latest.plan.maxPrice;
          }
          return { value, result: error };
        }
        if (value.draft) {
          if (maxPrice === null) delete value.draft.params.maxPrice;
          else value.draft.params.maxPrice = value.latest.plan.maxPrice;
        }
        delete value.needsPrice;
        if (value.clarify) waitForWindow(value, value.latest, value.clarify.candidates);
        if (value.missing === 'maxPrice') delete value.missing;
        value.lastActive = now();
        finalizeChanges(previous, value);
        return { value, result: undefined };
      });
      if (error) throw error;
    },

    async restore(id: string, config: AgentConfig, scope: SessionScope) {
      return sessions.run(sessionId(id)!, async stored => {
        const value = current(stored, config, scope);
        if (!scope.canRestore || !value?.latest || (value.draft && value.draft.expiresAt <= now()))
          return { value: undefined, result: undefined };
        // 刷新只能继续编辑需求，不能让另一页用之前的库存、报价或旧卡提交。
        contexts.delete(value);
        if (value.draft) delete value.draft.revision;
        if (value.clarify) waitForWindow(value, value.latest, value.clarify.candidates);
        const question = value.needsPrice ? absolutePrice : value.missing ? nextQuestion(value) : undefined;
        const options = value.needsPrice ? undefined : value.clarify?.options;
        return { value, result: { summary: summaryOf(value), question, options: structuredClone(options) } };
      });
    },

    async checkDraft(id: string, config: AgentConfig, scope: SessionScope, revision: string, consume = false) {
      const draft = await sessions.run(sessionId(id)!, async stored => {
        const value = current(stored, config, scope);
        if (!revision || !value?.draft || value.draft.revision !== revision || value.draft.expiresAt <= now())
          return { value, result: undefined };
        return { value: consume ? undefined : value, result: structuredClone(value.draft) };
      });
      if (!draft) throw new Error(expired);
      return draft;
    },

    async clear(id: string): Promise<void> {
      return sessions.run(sessionId(id)!, async () => ({ value: undefined, result: undefined }));
    },
  };
}
