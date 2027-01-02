import { isWeekend } from '../../../shared/time.ts';
import { yuanToCents } from '../../../shared/money.ts';
import { checkMaxPrice, validCourts, validDate, validWindow, validWindows } from './draft.ts';
import { mergeCourts } from './planCourts.ts';
import { checkActions, checkMultiWindows, checkPlan, checkPrice, deniesAction, discussing, gap, onlyLook, restartsPlan, unsupportedTarget, type CheckedPlan } from './planGuard.ts';
import { checkTiming } from './planTiming.ts';
import type { BookingPlan } from './planTypes.ts';
import { fitWindow, plain, preferencePlan, readCourts, takeExclusions, usesPreferences, windowFilter, type Preferences, type WindowFilter } from './preferences.ts';
import { questions } from './prompt.ts';
import { multipleDays, numberOf, priceQuestion, readChange, readRequest, unsureNote } from './semantics.ts';
import type { AgentConfig, AgentOptions } from './types.ts';
import { readWorkflow } from './workflow.ts';

/** 显式条件和习惯分开保存，撤销习惯时只撤销由习惯补的值。 */
export type SavedPlan = {
  plan: BookingPlan; defaults?: Preferences; inheritedCourts?: string[]; reviewNote?: string;
  /** 保留用户先说的时段限制，随后按习惯时不能用下午场补上午。 */
  period?: WindowFilter;
};
export type Missing = keyof typeof questions;

export function withoutPreferences({ plan, inheritedCourts, reviewNote, period }: SavedPlan): SavedPlan {
  const next = { ...plan };
  delete next.usePreferences;
  if (inheritedCourts) {
    const kept = plan.courts?.filter(c => !inheritedCourts.includes(c));
    if (kept?.length) next.courts = kept;
    else delete next.courts;
  }
  return { plan: next, reviewNote, period };
}

export function resolvePlan({ plan, defaults, reviewNote, period }: SavedPlan): CheckedPlan {
  const excluded = plan.excludeCourts ?? [];
  const courts = plan.courts ?? defaults?.courts?.filter(c => !excluded.includes(c) && !excluded.includes(c[0] + '区'));
  const byDate = !plan.date ? undefined : isWeekend(plan.date) ? defaults?.weekendWindow : defaults?.weekdayWindow;
  const window = plan.windows?.length ? undefined : plan.window ?? fitWindow(byDate, period);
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

export const absolutePrice = '请直接说明新的整单原价上限，例如“原价上限 400 元”。';
export type PriceChange = { delta: number; target: number };
const adjustVerb = /增加|加|(?<![最至])多|提高|上调|调高|减少|减去?|(?<![最至])少|降低|降|下调|调低|[+-]/;
const possibleChange = new RegExp('(?:' + adjustVerb.source + '|涨|增|上浮|下浮|压低|往[上下]提)(?!到|为|成|至)(?:了|上|掉|给|个|花|出|价|大约|约|整单|原价|预算|上限|人民币|¥)*' +
  /(?:\d+(?:\.\d+)?|[一二两三四五六七八九十百千]+)(?![\d.片个场天小时秒点号年月日:]|块(?!钱))/.source);
const exactChange = new RegExp('^(?:请|帮我|把|将)*(?:整单)?(原价(?:上限|预算)?|预算|上限)(?:再)?(' +
  adjustVerb.source + ')(?:了|上)?(\\d+(?:\\.\\d{1,2})?)元?[吧。!]*$');

function hasAdjustment(text: string) {
  // 只标记紧随金额字段的“块”，不能把另一分句的“少1块就捡漏”当作调价。
  const amounts = text.replace(/\d{4}-\d{1,2}-\d{1,2}|(?<!\d)\d{1,2}[点时]?-\d{1,2}(?!\d)/g, ' ')
    .replace(/((?:原价|预算|上限|卡价)[^,。;!\d不]{0,8}\d+(?:\.\d+)?)块(?!钱)/g, '$1元');
  return possibleChange.test(amounts);
}

export function isPriceEdit(message: string, plan?: BookingPlan) {
  const text = plain(message);
  return hasAdjustment(text.replace(/\s/g, '')) || readChange(text, plan ?? {}, !!plan?.cardMaxYuan, false).prices.mentioned;
}

/** 可疑的增量也要截住，避免后续把“加 50”当成上限 50。 */
export function priceChange(message: string, base: number | undefined, hasCard: boolean, config: AgentConfig): PriceChange | string | undefined {
  const raw = plain(message);
  const text = raw.replace(/\s/g, '');
  if (!hasAdjustment(text)) return;
  const match = exactChange.exec(text);
  if (/\d\s+\d/.test(raw)) return absolutePrice;
  if (!match || base === undefined || (hasCard && !match[1].includes('原价'))) return absolutePrice;
  try {
    const sign = /减|少|降|下调|调低|-/.test(match[2]) ? -1 : 1;
    const deltaCents = sign * yuanToCents(Number(match[3]), config.maxPrice);
    const target = (yuanToCents(base, config.maxPrice) + deltaCents) / 100;
    checkMaxPrice(target, config);
    return { delta: deltaCents / 100, target };
  } catch {
    return absolutePrice;
  }
}

export function onlyView(message: string) {
  return /^(?:我)?(?:只|仅)(?:想|要|是)?(?:查|看看?|查询|查看)(?:一下)?(?:当前|我的)?(任务(?:列表)?|订单|登录状态|场馆|规则)[。!]*$/
    .exec(plain(message).replace(/\s/g, ''))?.[1];
}

/** “不够就不订”不撤销够场订场，“不要订 B6”只排除场号。 */
export function actionLimit(message: string) {
  const text = plain(message).replace(/\s/g, '');
  if (discussing.test(text) || unsupportedTarget.test(text) || /[?]/.test(text) || onlyView(text)) return;
  if (/^(?:请)?(?:所有操作|全部操作|都)?(?:暂时|先)?(?:暂停(?:一下|所有操作|订场)?|(?:别|不要?|不用|勿)再?(?:操作|预?订场?|预约|下单|挂(?:任务)?|捡漏))[了吧。!]*$/.test(text))
    return { preview: true, pause: true };
  const scope = takeExclusions(text, '').text.replace(/(?:不要?|别)(?:预订|预约|订)(?=[ABV](?:\d|区))/gi, '')
    .replace(/(?:不够|不足|没场|没位)(?:就|则)?(?:不要?|别)(?:订场?|预约|下单)/g, '');
  const flow = readWorkflow([{ role: 'user', content: scope }]);
  const watch = deniesAction(scope, 'watch') || /(?:别|不要?|不用|勿)再?挂(?:任务)?(?:了|吧)?(?:$|[,。;!])/.test(scope);
  const book = deniesAction(scope, 'book');
  const release = deniesAction(scope, 'release');
  const branch = flow.mode === 'conditional' || /够就订|凑齐就订|不够就|不足就|没开售就|未开售就/.test(scope);
  if (onlyLook.test(scope) || (!branch && flow.mode === 'query')) return { preview: true };
  if (watch || book || release) return { watch, book, release };
}

export function restrictActions(plan: BookingPlan, limit: NonNullable<ReturnType<typeof actionLimit>>): BookingPlan {
  if (limit.preview || (plan.mode === 'watch' && limit.watch) || (plan.mode === 'book' && limit.book) ||
      (plan.mode === 'release' && limit.release)) return preview(plan);
  const next = { ...plan };
  if (limit.watch) {
    delete next.ifInsufficient;
    delete next.shortBy;
  }
  if (limit.book) delete next.ifAvailable;
  if (limit.release) delete next.ifNotOnSale;
  return next.mode === 'conditional' && !next.ifAvailable && !next.ifInsufficient && !next.ifNotOnSale ? preview(next) : next;
}

export type PlanEdit = {
  local?: BookingPlan;
  price?: PriceChange;
  limit?: ReturnType<typeof actionLimit>;
  deferWindow?: boolean;
  waiting?: boolean;
};

/** 只有已核对的条件能进入待补充状态。核对冲突返回问题，不替换上一份条件。 */
export function updatePlan(
  previous: SavedPlan | undefined, selected: string[] | undefined, input: BookingPlan, original: string,
  config: AgentConfig, now: number, readPreferences?: AgentOptions['readPreferences'], missing?: Missing | 'maxPrice', edit: PlanEdit = {},
): SavedPlan | string {
  const text = plain(original);
  const restart = restartsPlan(text);
  const { local, price, limit, deferWindow } = edit;
  if (/^(?:请)?(?:不要|不用|别|不是|并非|无需)(?:重新(?:开始|来|说)|重开|从头来)[了吧。!]*$/.test(text.replace(/\s/g, '')))
    return '已保留原条件，请说明要修改的内容。';
  if (deferWindow) {
    if (input.windows || (input.window && !validWindow(input.window))) return questions.window;
    if (input.date && input.date !== local?.date) return questions.date;
    input = { ...input };
    delete input.window;
    if (local?.date) input.date = local.date;
  }
  const narrow = previous && local && !restart && Object.keys(input).every(key =>
    Object.hasOwn(local, key) || (key === 'mode' && (input.mode === previous.plan.mode || (local.excludeCourts && input.mode === 'preview'))));
  if (narrow) {
    input = { ...input, operation: 'modify' };
    if (local.excludeCourts && input.mode === 'preview') delete input.mode;
  }
  if (price && !narrow) return absolutePrice;
  // 追问待补条件中途，模型误填 new 且用户未说重新开始时，按补充继续合并，避免中断追问。
  const fresh = input.operation === 'new' && (!missing || restart);
  if (unsupportedTarget.test(text)) return questions.unsupported;
  if (!discussing.test(text) && multipleDays(text)) return questions.unsupported;
  if (!fresh && !previous) return '当前没有有效草稿，请重新说明订场条件。';
  if (fresh && previous && !restart) return '要修改原方案还是重新开始？请说明要变更的条件。';
  if (!fresh && restart) return questions.action;
  if (input.operation === 'supplement' && !missing) return questions.action;
  if (fresh && (input.clearFields || input.useSelected)) return questions.action;
  if (fresh && input.mode && input.date && (input.window || input.windows) && input.courts && input.courtsNeeded && !input.usePreferences) {
    const checked = checkPlan(input, original, config, now);
    return typeof checked === 'string' ? checked : { plan: remember(checked), ...(checked.reviewNote ? { reviewNote: checked.reviewNote } : {}) };
  }
  if (input.window !== undefined && input.windows !== undefined) return questions.window;

  const old = fresh ? undefined : previous?.plan;
  const { text: actionText, excluded } = takeExclusions(text);
  const flow = readWorkflow([{ role: 'user', content: actionText }]);
  const query = limit?.preview || (!limit && (flow.mode === 'query' || onlyLook.test(text.replace(/\s/g, ''))));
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
      const denied = limit?.[action];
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
    ((narrow && local.excludeCourts) || !deniesAction(text, 'book')) && !deniesAction(text, 'watch') && !deniesAction(text, 'release') &&
    ((narrow && local.date && old.mode === 'book') ||
      !/试算|查|看看|如果|假如|要是|的话|不够|不足|没开售|未开售|预订|预约|下单|建单|捡漏|定时|开抢|抢场/.test(text.replace(/\s/g, ''))),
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
  let scope = timing.remaining.replace(gap, ' ');
  if (missing === 'courtsNeeded' && /^[一二两三四1-4]$/.test(scope.trim())) scope = scope.trim() + '块';
  const bareDay = missing === 'date' && /^(?:0?[1-9]|[12]\d|3[01])$/.test(scope.trim());
  const effectiveOldWindow = old ? resolvePlan(previous!).window : undefined;
  const change = readChange(scope, { ...(old ?? {}), window: effectiveOldWindow }, old?.cardMaxYuan !== undefined, missing === 'cardPrice');
  const request = readRequest([{ role: 'user', content: bareDay ? scope.trim() + '号' : scope }], config, now);
  const said = request.said;
  if (edit.waiting && local?.window && local.excludeCourts) {
    if (patch.windows) return questions.window;
    said.window = { options: [local.window] };
    patch.window ??= local.window;
  }
  if (edit.waiting && patch.window && !said.window?.options?.length) return questions.window;
  if (!said.window?.options && change.values.window) said.window = { options: [change.values.window] };
  const softUnsure: ('date' | 'window')[] = [];
  if (patch.date !== undefined) {
    if (!validDate(patch.date) || !said.date || (said.date.pick && !deferWindow) || said.date.part || said.date.ok?.(patch.date) === false)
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
  if (old && ((said.date?.options && !patch.date) || (!deferWindow && said.window?.options && !patch.window && !patch.windows)))
    return said.date?.options && !patch.date ? questions.date : questions.window;

  const amount = change.prices;
  if (price) {
    // “减 20”可能回填 -20、20 或新上限。方向只取原话，“加 20”不能接受 -20。
    if (patch.maxPrice !== undefined && ![price.delta, Math.abs(price.delta), price.target].includes(patch.maxPrice))
      return absolutePrice;
    patch.maxPrice = price.target;
  } else if (amount.unclear || (amount.mentioned && !amount.removed && !amount.original.length) ||
      (amount.removed && !patch.clearFields?.includes('maxPrice'))) return priceQuestion;
  if (!price && (patch.maxPrice !== undefined || amount.original.length)) {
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

  // 先保存已核对的排除项，再由 missingField 追问块数或场号。改期也不能恢复已经排除的场地。
  const { typed, zones } = readCourts(scope);
  const narrowing = !typed.length && (zones.length > 0 || excluded.length > 0);
  const staging = deferWindow || (edit.waiting && !patch.window && !patch.windows) ||
    (!!old && (narrowing || excluded.length > 0 || missing === 'courts' || missing === 'courtsNeeded'));
  // 缩小范围或补场时以快照中剩余的场地为准，记住哪些场号随本次习惯一起撤销。
  const base = old?.usePreferences && !old.courts && (narrowing || /加上|增加|添加|再加|补上/.test(scope))
    ? { ...old, courts: resolvePlan(previous!).courts } : old;
  const courts = mergeCourts(base, patch, scope, selected, staging, previous?.defaults?.courtsNeeded);
  if (typeof courts === 'string') return courts;
  Object.assign(plan, remember(patch), courts);
  if (old && !query) {
    if (flow.mode === 'conditional' && ((flow.watch && plan.ifInsufficient !== 'watch') ||
        (flow.release && plan.ifNotOnSale !== 'release'))) return questions.action;
    for (const [action, field] of [['book', 'ifAvailable'], ['watch', 'ifInsufficient'], ['release', 'ifNotOnSale']] as const) {
      const requested = change.actions.has(action) || (action === 'watch' && /[改换][^,。;]{0,14}(?:蹲场|守着|监控|候补|等退场)/.test(text));
      if (requested && !limit?.[action] && plan.mode !== action && plan[field] !== action) return questions.action;
    }
  }
  if (plan.mode !== 'release' && plan.ifNotOnSale !== 'release' && (patch.at !== undefined || patch.daysBefore !== undefined))
    return questions.release;
  if (plan.mode !== 'watch' && plan.ifInsufficient !== 'watch' && (patch.until !== undefined || patch.intervalSeconds !== undefined))
    return questions.watch;

  let defaults = plan.usePreferences && !fresh ? previous?.defaults : undefined;
  // 每份需求首次启用时确定快照。重复说“按老规矩”不能把后来保存的新名单和块数带入本次。
  if (plan.usePreferences && !old?.usePreferences && usesPreferences(scope)) {
    try {
      const habits = readPreferences?.();
      const preference = preferencePlan(scope, habits);
      defaults = preference.defaults;
      // 候选不足时保留需求量，由会话保存日期、时段和排除项后再追问。
      if (preference.missing === 'courtsNeeded') defaults = { ...defaults, courtsNeeded: habits?.courtsNeeded };
    } catch {
      return '常用条件暂不可用，请直接说明打球时段、场地顺序和块数。';
    }
  }
  const period = plan.window || plan.windows ? undefined
    : said.window?.part ? windowFilter([scope]) ?? 'explicit' : previous?.period;
  const reviewNote = softUnsure.length ? unsureNote(softUnsure)
    : !patch.date && !patch.window && !patch.windows ? previous?.reviewNote : undefined;
  let saved: SavedPlan = { plan, defaults, period, ...(reviewNote ? { reviewNote } : {}) };
  const inherited = base !== old ? base?.courts : previous?.inheritedCourts;
  if (inherited && plan.courts && !change.reference) {
    saved.inheritedCourts = inherited.filter(c => plan.courts!.includes(c) && !typed.includes(c));
    if (!plan.usePreferences) saved = withoutPreferences(saved);
  }
  const resolved = resolvePlan(saved);
  if (resolved.courts && !(staging && !resolved.courts.length) && !validCourts(resolved.courts)) return questions.courts;
  if (!staging && !defaults && resolved.courts && resolved.courtsNeeded && resolved.courts.length < resolved.courtsNeeded) return questions.courtsNeeded;
  if (resolved.shortBy && resolved.courtsNeeded && resolved.shortBy > resolved.courtsNeeded) return questions.courtsNeeded;
  return saved;
}
