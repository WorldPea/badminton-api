import { isWeekend } from '../../../shared/time.ts';
import { checkMaxPrice, validCourts, validDate, validWindow, validWindows } from './draft.ts';
import { mergeCourts } from './planCourts.ts';
import { checkActions, checkMultiWindows, checkPlan, checkPrice, deniesAction, discussing, gap, onlyLook, unsupportedTarget, type CheckedPlan } from './planGuard.ts';
import { checkTiming } from './planTiming.ts';
import type { BookingPlan } from './planTypes.ts';
import { plain, preferencePlan, startsOver, usesPreferences, type Preferences } from './preferences.ts';
import { questions } from './prompt.ts';
import { multipleDays, numberOf, priceQuestion, readChange, readRequest, unsureNote } from './semantics.ts';
import type { AgentConfig, AgentOptions } from './types.ts';
import { readWorkflow } from './workflow.ts';

/** 显式条件和习惯分开保存，撤销习惯时只撤销由习惯补的值。 */
export type SavedPlan = { plan: BookingPlan; defaults?: Preferences; reviewNote?: string };
export type Missing = keyof typeof questions;

export function resolvePlan({ plan, defaults, reviewNote }: SavedPlan): CheckedPlan {
  const excluded = plan.excludeCourts ?? [];
  const courts = plan.courts ?? defaults?.courts?.filter(c => !excluded.includes(c) && !excluded.includes(c[0] + '区'));
  const window = plan.windows?.length ? undefined
    : (plan.window ?? (plan.date && isWeekend(plan.date) ? defaults?.weekendWindow : defaults?.weekdayWindow));
  return { ...plan, courts, window, courtsNeeded: plan.courtsNeeded ?? defaults?.courtsNeeded, ...(reviewNote ? { reviewNote } : {}) };
}

export function missingField(plan: BookingPlan): Missing | undefined {
  if (!plan.date) return 'date';
  if (!plan.window && !plan.windows?.length) return 'window';
  if (!plan.courts?.length) return 'courts';
  if (!plan.courtsNeeded || plan.courtsNeeded > plan.courts.length || (plan.shortBy && plan.shortBy > plan.courtsNeeded)) return 'courtsNeeded';
  if (!plan.mode) return 'action';
}

const labels = {
  maxPrice: '原价(?:上限|限制|限额)?|预算', cardMaxYuan: '卡价(?:上限|限制|条件)?',
  until: '截止(?:时间|时刻)?', intervalSeconds: '间隔', daysBefore: '提前天数', at: '开抢(?:时间|时刻)',
};
const clear = (label: string) => new RegExp('^(?:(?:取消|清除|去掉|删除|不设|不要|不用)(?:整单)?(?:' + label +
  ')|(?:整单)?(?:' + label + ')(?:取消|去掉|不限|不要|不设|恢复默认|用默认))(?:了|吧)?$');

function forget(plan: BookingPlan, patch: BookingPlan, text: string) {
  const clauses = text.replace(/\s/g, '').split(/[,。;!、\n]/).map(s => s.replace(/^(?:请|帮我|把|将)+/, ''));
  for (const field of patch.clearFields ?? []) {
    if (patch[field] !== undefined || !clauses.some(clause => clear(labels[field]).test(clause))) return questions.action;
    delete plan[field];
    if (field === 'cardMaxYuan') {
      delete plan.cardStrict;
      delete plan.needQuote;
    }
  }
}

/** 原文摘录只用于当轮举证，不把原话、指代或清除命令存进下一轮。 */
function remember({ bookText, watchText, releaseText, clearFields, useSelected, reviewNote: _note, ...plan }: CheckedPlan): BookingPlan {
  return { ...plan, operation: 'new' };
}

/** 切换为只查时同时去掉旧分支，后续改期不能重新激活。 */
export function preview({ ifAvailable, ifInsufficient, ifNotOnSale, shortBy, bookText, watchText, releaseText, ...rest }: BookingPlan): BookingPlan {
  return { ...rest, mode: 'preview' };
}

/** 只有已核对的条件能进入待补充状态。核对冲突返回问题，不替换上一份条件。 */
export function updatePlan(
  previous: SavedPlan | undefined, selected: string[] | undefined, input: BookingPlan, original: string,
  config: AgentConfig, now: number, readPreferences?: AgentOptions['readPreferences'], missing?: Missing,
): SavedPlan | string {
  const text = plain(original);
  // 追问待补条件中途，模型误填 new 且用户未说重新开始时，按补充继续合并，避免中断追问。
  const fresh = input.operation === 'new' && (!missing || startsOver(text));
  if (unsupportedTarget.test(text)) return questions.unsupported;
  if (!discussing.test(text) && multipleDays(text)) return questions.unsupported;
  if (!fresh && !previous) return '当前没有有效草稿，请重新说明订场条件。';
  if (fresh && previous && !startsOver(text)) return '要修改原方案还是重新开始？请说明要变更的条件。';
  if (!fresh && startsOver(text)) return questions.action;
  if (input.operation === 'supplement' && !missing) return questions.action;
  if (fresh && (input.clearFields || input.useSelected)) return questions.action;
  if (fresh && input.mode && input.date && (input.window || input.windows) && input.courts && input.courtsNeeded && !input.usePreferences) {
    const checked = checkPlan(input, original, config, now);
    return typeof checked === 'string' ? checked : { plan: remember(checked), ...(checked.reviewNote ? { reviewNote: checked.reviewNote } : {}) };
  }
  if (input.window !== undefined && input.windows !== undefined) return questions.window;

  const old = fresh ? undefined : previous?.plan;
  const flow = readWorkflow([{ role: 'user', content: text }]);
  const query = flow.mode === 'query' || onlyLook.test(text.replace(/\s/g, ''));
  const patch = query ? preview(input) : { ...input };
  const plan: BookingPlan = old ? { ...old } : { operation: 'new' };
  const invalidClear = forget(plan, patch, text);
  if (invalidClear) return invalidClear;
  const gaps = [...text.matchAll(gap)].map(m => numberOf(m[1]));
  if (!query && old) {
    if (flow.mode === 'unclear' || discussing.test(text) ||
        /取消预约|取消订场|退订|合适[就才]|(?:没(?:有)?说|不是说|别|不要|不用)[^,。;]{0,12}(?:改|调|变|提高|降低|换|加到)/.test(text) ||
        (gaps.length && patch.shortBy !== gaps[0])) return questions.action;
    for (const [field, action] of [
      ['ifAvailable', 'book'], ['ifInsufficient', 'watch'], ['ifNotOnSale', 'release'],
    ] as const) {
      const denied = deniesAction(text, action);
      if (patch[field] === 'preview' && old[field] === action && !denied) return questions.action;
      if (!denied || (old[field] !== action && old.mode !== action)) continue;
      if (patch.mode !== 'conditional' || old.mode !== 'conditional') return questions.action;
      delete plan[field];
      if (action === 'watch') delete plan.shortBy;
    }
  }
  const branches = patch.ifAvailable || patch.ifInsufficient || patch.ifNotOnSale;
  const redundantMode = Boolean(
    old && !query && patch.mode && patch.mode === old.mode && !branches && patch.shortBy === undefined &&
    !patch.bookText && !patch.watchText && !patch.releaseText && !gaps.length &&
    !deniesAction(text, 'book') && !deniesAction(text, 'watch') && !deniesAction(text, 'release') &&
    !/试算|查|看看|如果|假如|要是|的话|不够|不足|没开售|未开售|预订|预约|下单|建单|捡漏|定时|开抢|抢场/.test(text.replace(/\s/g, '')),
  );
  if (redundantMode) delete patch.mode;
  if (patch.mode || branches || patch.shortBy !== undefined || patch.bookText || patch.releaseText || patch.watchText) {
    if (!patch.mode && branches && old?.mode === 'conditional') patch.mode = 'conditional';
    const issue = checkActions(patch, original, text, flow, gaps);
    if (issue) return issue;
    if (old && patch.mode === 'preview' && !query && !/试算|查|看看/.test(text)) return questions.action;
    if (patch.mode !== old?.mode) {
      delete plan.ifAvailable;
      delete plan.ifInsufficient;
      delete plan.ifNotOnSale;
      delete plan.shortBy;
    }
    if (patch.ifInsufficient) delete plan.shortBy;
  }
  const timing = checkTiming({ ...patch, date: patch.date ?? old?.date }, text, config, now);
  if (timing.question) return timing.question;
  const scope = timing.remaining.replace(gap, ' ');
  const bareDay = missing === 'date' && /^(?:0?[1-9]|[12]\d|3[01])$/.test(scope.trim());
  const effectiveOldWindow = old ? resolvePlan(previous!).window : undefined;
  const change = readChange(scope, { ...(old ?? {}), window: effectiveOldWindow }, old?.cardMaxYuan !== undefined, missing === 'cardPrice');
  const request = readRequest([{ role: 'user', content: bareDay ? scope.trim() + '号' : scope }], config, now);
  const said = request.said;
  if (!said.window?.options && change.values.window) said.window = { options: [change.values.window] };
  const softUnsure: ('date' | 'window')[] = [];
  if (patch.date !== undefined) {
    if (!validDate(patch.date) || !said.date || said.date.pick || said.date.part || said.date.ok?.(patch.date) === false)
      return questions.date;
    if (said.date.options) {
      if (!said.date.options.includes(patch.date)) return questions.date;
    } else softUnsure.push('date');
  }
  if (patch.windows !== undefined) {
    if (!validWindows(patch.windows) || !checkMultiWindows(patch.windows, request)) return questions.window;
    delete plan.window;
  }
  if (patch.window !== undefined) {
    if (!validWindow(patch.window) || !said.window || said.window.pick || said.window.part || said.window.ok?.(patch.window) === false)
      return questions.window;
    if (said.window.options) {
      if (said.window.options.length !== 1 || said.window.options[0].join() !== patch.window.join()) return questions.window;
    } else softUnsure.push('window');
    delete plan.windows;
  }
  if (old && ((said.date?.options && !patch.date) || (said.window?.options && !patch.window && !patch.windows)))
    return said.date?.options && !patch.date ? questions.date : questions.window;

  const amount = change.prices;
  if (amount.unclear || (amount.mentioned && !amount.removed && !amount.original.length) ||
      (amount.removed && !patch.clearFields?.includes('maxPrice'))) return priceQuestion;
  if (patch.maxPrice !== undefined || amount.original.length) {
    if (patch.maxPrice === undefined || amount.original.length !== 1 || amount.original[0] !== patch.maxPrice) return priceQuestion;
    try { checkMaxPrice(patch.maxPrice, config); } catch { return priceQuestion; }
  }
  if (patch.clearFields?.includes('cardMaxYuan')) {
    if (patch.cardStrict !== undefined || patch.needQuote) return questions.cardPrice;
  } else {
    if (old?.needQuote && patch.needQuote === false) return questions.cardPrice;
    const issue = checkPrice(patch, request, flow, text);
    if (issue) return issue;
    if (patch.cardMaxYuan !== undefined) plan.cardStrict = patch.cardStrict === true;
  }

  const courts = mergeCourts(old, patch, scope, selected);
  if (typeof courts === 'string') return courts;
  Object.assign(plan, remember(patch), courts);
  if (plan.mode !== 'release' && plan.ifNotOnSale !== 'release' && (patch.at !== undefined || patch.daysBefore !== undefined))
    return questions.release;
  if (plan.mode !== 'watch' && plan.ifInsufficient !== 'watch' && (patch.until !== undefined || patch.intervalSeconds !== undefined))
    return questions.watch;

  let defaults = plan.usePreferences && !fresh ? previous?.defaults : undefined;
  if (plan.usePreferences && usesPreferences(scope)) {
    try {
      const preference = preferencePlan(scope, readPreferences?.());
      if (preference.missing) return questions[preference.missing];
      defaults = preference.defaults;
    } catch {
      return '常用条件暂不可用，请直接说明打球时段、场地顺序和块数。';
    }
  }
  const reviewNote = softUnsure.length ? unsureNote(softUnsure)
    : !patch.date && !patch.window && !patch.windows ? previous?.reviewNote : undefined;
  const saved: SavedPlan = { plan, defaults, ...(reviewNote ? { reviewNote } : {}) };
  const resolved = resolvePlan(saved);
  if (resolved.courts && !validCourts(resolved.courts)) return questions.courts;
  if (resolved.courts && resolved.courtsNeeded && resolved.courts.length < resolved.courtsNeeded) return questions.courtsNeeded;
  if (resolved.shortBy && resolved.courtsNeeded && resolved.shortBy > resolved.courtsNeeded) return questions.courtsNeeded;
  return saved;
}
