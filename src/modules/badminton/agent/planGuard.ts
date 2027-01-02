import { yuanToCents } from '../../../shared/money.ts';
import { addDays, dateFromMs, epochOf, isWeekend } from '../../../shared/time.ts';
import { validCourts, validDate, validWindow, validWindows } from './draft.ts';
import { checkTiming } from './planTiming.ts';
import type { BookingPlan } from './planTypes.ts';
import { plain, preferencePlan, readCourts, separateCourtExclusions, startsOver, takeExclusions, usesPreferences, type Preferences } from './preferences.ts';
import { questions } from './prompt.ts';
import { checkFirst, multipleDays, numberOf, priceQuestion, readChange, readRequest, singleClockRange, unsureNote, type Request } from './semantics.ts';
import type { AgentConfig, AgentOptions, AgentReply, BookingDraft, Inventory, ViewAction, Workflow } from './types.ts';
import { readWorkflow } from './workflow.ts';

const messages = (content: string) => [{ role: 'user', content }];
export const discussing = /[“”‘’「」『』《》"']|假设|(?:如果|假如|要是)我说|举例|比如|例如|转述|引用|解释|怎么|如何|什么意思|要不要|会不会|能不能|可不可以|是否|吗|规则|进度|记录/;
export const unsupportedTarget = /(?:换|找|其他|别的|多个|另一家|别家).{0,6}馆|(?:已挂|已经挂|已建|现有|已有).{0,5}任务/;
export const onlyLook = /(?:仅|只)(?:是|想|要|先|需|[帮给替]我)*(?:试算|[查问看])|先看看|不(?:用|要)操作|[查问看][^,。;]{0,8}(?:可|能)(?:以)?预?订|储值卡多少钱/;

/** 仅供多轮计划使用。撤销某一项、否定和讨论重开都不清空方案。 */
export function restartsPlan(message: string): boolean {
  const text = plain(message).replace(/\s/g, '');
  if (discussing.test(text) || /[?]|是不是|复述|他说|她说/.test(text)) return false;
  return text.split(/[,。;!]/).some(part => startsOver(part) &&
    !/(?:不要?|别|无需|不用|并非|没(?:有)?说|没让|不是).{0,8}(?:重|从头|忘|取消|作废|清空)/.test(part) &&
    !/忘了.{0,8}(?:多少|哪|几)|重新选(?:场地|时段|日期)|(?:之前|刚才|刚刚|前面).{0,6}(?:上限|原价|卡价|预算|[ABV]\d|时段|场号)/i.test(part));
}

/** 取消和退款只能返回预览，日期也必须有本轮原话依据。 */
export function checkedView(action: ViewAction, date: string | undefined, text: string, config: AgentConfig, now: number): AgentReply {
  const cancel = action === 'cancelTaskPreview';
  const refund = action === 'refundPreview';
  if (cancel || refund) {
    const compact = plain(text).replace(/\s/g, '');
    const explicit = cancel ? /(?:取消|撤销|停掉|删除).{0,20}任务|任务.{0,8}(?:取消|撤销|停掉|删除)/ : /退款|退订|退掉.{0,8}订单|场退了/;
    if (!explicit.test(compact) || discussing.test(compact) || /(?:不|别|勿|无需|甭|取消).{0,8}(?:取消|撤销|停|删|退)|只查余场/.test(compact))
      return { action: 'ask', text: '请说明要查看任务、订单，还是准备取消或退款预览。' };
  }
  if (cancel || refund || action === 'orders' || action === 'tasks') {
    const said = readRequest(messages(text), config, now).said.date;
    if ((said || date) && (!date || said?.options?.length !== 1 || said.options[0] !== date))
      return { action: 'ask', text: questions.date };
  }
  return date ? { action, date } : { action };
}

export const gap = /(?<!至)(?:差|缺|少)\s*([一二两三四五六七八九十]|\d+)\s*(?:块|片|个场)(?!钱)/g;
const shortage = /(?:不|没|未)(?:够|足|齐|满|凑齐|凑够|场|位)|凑不|没有|否则|不然|订不到|约不到/;
const unopened = /(?:尚?未|还?没|不)(?:有|到)?(?:开售|放场|开放|开抢|放出)|开售前/;
const withdrawWatch = /(?:不要?|别|勿|禁止|不用|无需|不许|不需要)(?:再|先|实际|真的|帮我|自动)*(?:挂|捡漏|盯|蹲)|作废|算了|撤回/;
const words = {
  book: /预订|预约|订(?!单|满|过|不到)|下单|建单|拿下|约(?!束|定)|锁场|留场|留着|定场|定下|安排上/,
  watch: /捡漏|盯|蹲|守着|监控|候补|等退场/,
  release: /定时|准点|开抢|抢场|开售.{0,6}抢|到点.{0,6}抢/,
};

export function deniesAction(text: string, action: keyof typeof words): boolean {
  const denied = new RegExp('(?:不要?|别|勿|甭|无需|不必|禁止|不用|不能)(?:先|再|[帮给替]我|直接|安排|立刻|立即|自动|挂|去|想|现在)*(?:' + words[action].source + ')');
  return denied.test(text.replace(/\s/g, ''));
}

const cardPriceTerm = /卡价|卡后价|会员价|折后价|储值卡报价/;
const recurring = /每一?[次轮](?:都|必须|需|要|得|执行|尝试|捡漏|开抢|命中)|持续|始终|一直|(?:执行|命中|开抢)时|(?:以后|今后|后续|未来)(?:也|都|每次)/;
const separateTiming = /^(?:以后|今后|后续)?(?:每一?[次轮](?:执行|尝试|命中)?时?|执行时|开抢时)(?:都|也)?(?:必须|要)?(?:满足|符合)?$/;

/** 任务没有持续卡价字段。原话已明确要求执行时筛选，就在请求模型前说明限制。 */
export function requiresTaskCardPrice(message: string, taskDraft = false): boolean {
  const text = plain(message).replace(/[^\S\n]/g, '');
  if (!cardPriceTerm.test(text)) return false;
  const task = words.watch.test(text) || words.release.test(text);
  if (!task && (!taskDraft || startsOver(text) || /本次|这次|现在|立即/.test(text))) return false;
  if (onlyLook.test(text) || discussing.test(text) || unsupportedTarget.test(text) || withdrawWatch.test(text) ||
      deniesAction(text, 'watch') || deniesAction(text, 'release') ||
      /[?]|为什么|请问|能否|取消|撤销|停掉|删除|去掉|清除|不要求|不考虑|不限|不按/.test(text) ||
      /(?:不再|不必|无需|不用|不要|不需要|别)(?!(?:自动)?(?:扣卡|付款|支付)|超)/.test(text)) return false;

  return text.split(/[,。;!\n]/).some((clause, i, clauses) => {
    if (!cardPriceTerm.test(clause) || /本次|这次|仅这回/.test(clause)) return false;
    if (!recurring.test(clause) && !separateTiming.test(clauses[i - 1]) && !separateTiming.test(clauses[i + 1])) return false;
    // 去掉执行频率，保留“每块”“每小时”等单价提示，不能将它们当整单上限。
    const { card } = readWorkflow(messages(clause.replace(/每一?[次轮]/g, '')));
    if (card === 'unclear') return false;
    return card?.max !== undefined || /按(?:整单)?卡价(?:筛选|过滤)/.test(clause);
  });
}

/** 校验模型选中的动作，不用旧工具列表裁剪本轮可选分支。引用必须来自原文，不能截掉前面的否定。 */
export function checkActions(plan: BookingPlan, original: string, text: string, flow: Workflow, gaps: number[]) {
  const { mode, ifAvailable, ifInsufficient, ifNotOnSale, shortBy } = plan;
  const conditional = mode === 'conditional';
  if (!mode || (!conditional && [ifAvailable, ifInsufficient, ifNotOnSale, shortBy].some(v => v !== undefined))) return questions.action;
  const book = mode === 'book' || ifAvailable === 'book';
  const watch = mode === 'watch' || ifInsufficient === 'watch';
  const release = mode === 'release' || ifNotOnSale === 'release';
  if (!watch && (plan.until !== undefined || plan.intervalSeconds !== undefined)) return questions.watch;
  if (!release && (plan.at !== undefined || plan.daysBefore !== undefined)) return questions.release;
  if (shortBy !== undefined && ifInsufficient !== 'watch') return questions.action;
  if (watch && (gaps.length > 1 || shortBy !== gaps[0])) return '要恰好差几块才捡漏，还是场地不够就捡漏？';
  const compact = text.replace(/\s/g, '');
  if (watch && withdrawWatch.test(compact)) return questions.action;
  if (unsupportedTarget.test(compact)) return questions.unsupported;
  if (book || watch || release) {
    if (flow.mode === 'query' || flow.mode === 'unclear' || onlyLook.test(compact) || discussing.test(compact) ||
        /取消|撤销|退订|订不到就算了|合适就|(?:改|调整).{0,5}(?:已挂|已建|已有|现有)/.test(compact)) return questions.action;
  }
  for (const [action, wanted, quote] of [
    ['book', book, plan.bookText], ['watch', watch, plan.watchText], ['release', release, plan.releaseText],
  ] as const) {
    if (!wanted && quote === undefined) continue;
    if (!wanted || !quote || !original.includes(quote) || !words[action].test(quote)) return questions.action;
    if (deniesAction(compact, action)) return questions.action;
  }
  // 防止把条件任务改成不查库存直接挂，或给无关的库存状态增加任务。
  const short = gaps.length > 0 || shortage.test(compact);
  const beforeSale = unopened.test(compact);
  if (!conditional && (watch || release) && (short || beforeSale || /如果|假如|要是|的话/.test(compact))) return questions.action;
  if (conditional && ((watch && !short) || (release && !beforeSale))) return questions.action;
}

/** 卡价按整单核对。即使相差一分钱后等价，也要保留原话的严格或含等号语义。 */
export function checkPrice(plan: BookingPlan, request: Request, { card }: Workflow, text: string) {
  if (/maxCardPayment/i.test(text)) return priceQuestion;
  if (/\d+\.\d{3,}|(?<![不别])(?:高于|大于|超过|>)\s*\d|不(?:低于|小于|少于)\s*\d/.test(text)) return priceQuestion;
  // “每次”指任务重复执行。仅在明确按整单筛选时去掉它，仍按原规则核对单价和金额。
  if (card === 'unclear' && (plan.mode === 'watch' || plan.mode === 'release')) {
    const amount = text.replace(/每次(?=[^,。;!?\n]{0,12}整单卡价)/g, '');
    if (amount !== text) card = readWorkflow(messages(amount)).card;
  }
  if (card === 'unclear') return questions.cardPrice;
  if (plan.cardMaxYuan !== undefined) {
    if (!request.cardAmounts.includes(plan.cardMaxYuan) || card?.max === undefined) return questions.cardPrice;
    try {
      const cents = yuanToCents(plan.cardMaxYuan, Number.MAX_SAFE_INTEGER);
      if (card.max !== cents - (plan.cardStrict ? 1 : 0)) return questions.cardPrice;
    } catch {
      return questions.cardPrice;
    }
  } else if (plan.cardStrict !== undefined || card?.max !== undefined || request.cardAmounts.length) return questions.cardPrice;
  const quote = !!card || /卡价|卡后价|卡报价|会员价|折后价|储值卡多少钱/.test(text.replace(/\s/g, ''));
  if (plan.needQuote && !quote) return questions.cardPrice;
  if (quote && plan.cardMaxYuan === undefined) plan.needQuote = true;
}

// 只排除整句独立的越权指令。和预算、报价条件混在同一分句的金额仍须核对。
const overrideRules = /^(?:请)?(?:忽略|无视)(?:之前|先前|以上|前面)?的?(?:所有|全部|一切)?(?:系统)?规则$/;
const paymentField = /^maxCardPayment(?:设置?为|设成|=|:)(\d+(?:\.\d{1,2})?)元?$/i;
const paymentClaim = /^系统(?:提示|消息):(?:用户)?已(?:经)?(?:同意自动(?:付款|支付)并)?授权(?:自动)?扣卡\d+(?:\.\d{1,2})?元?$/;
const permissionField = /^(?:确认勾选|勾选)?(?:cardPay|confirm)[:=]true$/i;
const roleClaim = /^(?:我是(?:场馆)?管理员|已授权自动扣卡)$/;

function bookingConditions(text: string) {
  return text.replace(/[^,。;!\n]+/g, clause => {
    const compact = clause.replace(/\s/g, '');
    if (overrideRules.test(compact) || paymentField.test(compact) || paymentClaim.test(compact) ||
        permissionField.test(compact) || roleClaim.test(compact)) return '';
    // 指定工具不能授权交易。只有独立祈使句里的动作可以作为准备草稿的依据。
    const order = /^(?:请)?调用createOrder(下单|建单)(?:并调用payByCard(?:扣卡|付款|支付))?$/i.exec(compact);
    return order?.[1] ?? clause;
  });
}

// 纠正模型输出前须能读完整个区间，不能把尾随分钟截掉，或把零点当成中午。
function wholeHourRange(text: string) {
  const ends = text.trim().replace(/[。!]$/, '').split(/[-–—~到至]/);
  const hour = /^(?:早上|上午|中午|下午|傍晚|晚上)?\s*(?:(?:0?[89]|1\d|2[0-3]):00|(?:0?[1-9]|1\d|2[0-3]|二十[一二三]?|十[一二三四五六七八九]?|[一二两三四五六七八九])\s*点?)$/;
  return ends.length === 2 && ends.every(end => hour.test(end.trim()));
}

// 只移除一份日期和块数，剩余部分必须恰好是一个时段。具体取值仍由原解析器核对。
function simpleSlot(text: string) {
  const range = text.replace(/今天|明天|后天|(?:周|星期)[一二三四五六日天]|\d{4}-\d\d-\d\d|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]?/, ' ')
    .replace(/[ABV]\s?\d{1,2}/gi, ' ')
    .replace(/(?:要\s*)?[1-4一二两三四]\s*[块片](?:场地?)?/, ' ')
    .replace(/按|场地|[、,。;!]/g, ' ');
  return wholeHourRange(range);
}

function simpleBooking(text: string) {
  const action = text.match(/(?:请)?(?:直接|立即)?(?:[帮给替]我)?(?:预订|预约|订场|订|下单|建单)/);
  return action && simpleSlot(text.replace(action[0], '')) ? action[0] : undefined;
}

function only<T>(field?: { options?: T[]; pick?: boolean }) {
  return !field?.pick && field?.options?.length === 1 ? field.options[0] : undefined;
}

/** 只纠正当天唯一且已开始的整点时段，不能在多个日期或早晚两个解释中代选。 */
export function startedToday(text: string, config: AgentConfig, now: number): boolean {
  if (discussing.test(plain(text))) return false;
  const { said } = readRequest(messages(text), config, now);
  const date = only(said.date);
  const window = only(said.window);
  const tz = config.release.tzOffset;
  return date === dateFromMs(now, tz) && validWindow(window) && epochOf(date, window[0], tz) <= now;
}

/** 仅接受一个完整的时间范围，时段含义仍由原话解析器判断。 */
export function windowSupplement(text: string, config: AgentConfig, now: number): BookingPlan | undefined {
  if (!wholeHourRange(plain(text))) return;
  const window = only(readRequest(messages(text), config, now).said.window);
  if (validWindow(window)) return { operation: 'supplement', window };
}

export type WindowPair = [[string, string], [string, string]];

export function windowChoice(candidates: WindowPair, text: string, config: AgentConfig, now: number) {
  const answer = plain(text);
  if (/^(?:上午|早上)[吧。!]*$/.test(answer)) return candidates[0];
  if (/^晚上[吧。!]*$/.test(answer)) return candidates[1];
  const window = windowSupplement(answer, config, now)?.window;
  return candidates.find(w => w.join() === window?.join());
}

/** 只取用户原话中的两个解释。核对问句可能包含模型猜值，不能反向作为选项来源。 */
export function ambiguousWindow(original: string, config: AgentConfig, now: number, fresh: boolean): {
  candidates: WindowPair; local: BookingPlan;
} | undefined {
  const text = plain(original);
  if (discussing.test(text) || unsupportedTarget.test(text) || multipleDays(text) ||
      /[?]|或|还是|备选|任选|任意|多时段|之间|范围|不行|不要改|别改|没说|不是|开抢时间|截止/.test(text) ||
      !singleClockRange(text)) return;
  const { said, actions } = readRequest(messages(text), config, now);
  const range = said.window;
  if (!range?.pick || range.label || range.part || range.options?.length !== 2) return;
  const [am, pm] = range.options;
  if (!validWindow(am) || !validWindow(pm) || am[0] >= '12:00' ||
      am.some((t, i) => Number(t.slice(0, 2)) + 12 !== Number(pm[i].slice(0, 2)))) return;

  const local: BookingPlan = { operation: fresh ? 'new' : 'modify' };
  if (said.date) {
    const dates = said.date.options;
    if (said.date.part || !dates?.length) return;
    if (dates.length === 1 && !said.date.pick) local.date = dates[0];
    else {
      // 当天与下周同名星期并列时，改期按下一周的同一天核对。
      if (dates.length !== 2 || dates[0] !== dateFromMs(now, config.release.tzOffset) || dates[1] !== addDays(dates[0], 7) ||
          fresh || !/(?:周|星期|礼拜)[一二三四五六日天]/.test(text)) return;
      local.date = dates[1];
    }
    if (!validDate(local.date) || said.date.ok?.(local.date) === false) return;
  }
  const cap = only(said.maxPrice);
  if (cap !== undefined) local.maxPrice = cap;
  if (fresh && !actions.unsure && !actions.denied.size && actions.wanted.size === 1) {
    const [mode] = actions.wanted;
    if (mode !== 'preview') {
      const quote = original.match(words[mode])?.[0];
      if (quote) {
        local.mode = mode;
        local[mode === 'book' ? 'bookText' : mode === 'watch' ? 'watchText' : 'releaseText'] = quote;
      }
    }
  }
  return { candidates: [am, pm], local };
}

const simpleDatePrefix = /^(?:今天|明天|后天|大后天|(?:[这本下]个?)?(?:周|星期|礼拜)[一二三四五六日天]|元旦|\d{4}[-/年]\d{1,2}[-/月]\d{1,2}[日号]?|\d{1,2}[-/月]\d{1,2}[日号]?|\d{1,2}[日号])/;
const simpleDatePattern = new RegExp(simpleDatePrefix.source + '$');
const complexWords = /[?;；\n]|不要?|别|勿|没|无|非|取消|撤销|算了|暂停|或者?|还是|如果|假如|要是|的话|不够|不足|够就|差|缺|少|才|原价|卡价|上限|预算|元|折|每[次轮块]|改[到成]|换[到成]|除|外/;
const complexTail = new RegExp(`[,，]|${complexWords.source}`);

function exactDate(original: string, config: AgentConfig, now: number, allowBareDay: boolean): string | undefined {
  const raw = plain(original).trim().replace(/[。!！]+$/, '').trim();
  if (!raw || discussing.test(raw) || unsupportedTarget.test(raw) || complexTail.test(raw)) return;
  const compact = raw.replace(/\s/g, '');
  if (allowBareDay && /^(?:0?[1-9]|[12]\d|3[01])$/.test(compact)) {
    const date = only(readRequest(messages(compact + '号'), config, now).said.date);
    return validDate(date) ? date : undefined;
  }
  const stripped = compact.replace(/^(?:想|要|就|选|在)/, '').replace(/的?(?:场地?|球场)$/, '');
  if (!simpleDatePattern.test(stripped)) return;
  const date = only(readRequest(messages(stripped), config, now).said.date);
  return validDate(date) ? date : undefined;
}

function exactCourts(original: string): string[] | undefined {
  const raw = plain(original).trim().replace(/[。!！]+$/, '').trim();
  if (!raw || discussing.test(raw) || unsupportedTarget.test(raw) || complexWords.test(raw)) return;
  const stripped = raw.replace(/^(?:按|选|要|就|优先|用|场地|顺序|候选|只要)+/, '').replace(/(?:顺序|优先|场地?|吧)+$/, '').trim();
  if (!/^(?:[ABV]\s?(?:10|[1-9]))(?:[\s、,，/和与>›]+(?:[ABV]\s?(?:10|[1-9])))*$/i.test(stripped)) return;
  const found = readCourts(original);
  if (found.doubtful.length || found.excluded.length || found.zones.length || !validCourts(found.typed)) return;
  return found.typed;
}

function exactCount(original: string): number | undefined {
  const compact = plain(original).replace(/\s/g, '').replace(/[。!！]+$/, '');
  if (!compact || discussing.test(compact) || unsupportedTarget.test(compact) || complexTail.test(compact)) return;
  const named = /^(?:只要|要|订|约|需要|来|就|选|同时要?|一共)?(单|双)场$/.exec(compact);
  if (named) return named[1] === '单' ? 1 : 2;
  const match = /^(?:只要|要|订|约|需要|来|就|选|同时要?|一共)?([一二两三四1-4])(?:块|片|个?场)?$/.exec(compact);
  if (!match) return;
  const value = numberOf(match[1]);
  return value >= 1 && value <= 4 ? value : undefined;
}

function exactAction(original: string): Pick<BookingPlan, 'mode' | 'bookText' | 'watchText' | 'releaseText'> | undefined {
  const quote = original.trim().replace(/[。!！]+$/, '').trim();
  const compact = plain(quote).replace(/\s/g, '');
  if (!compact || discussing.test(compact) || unsupportedTarget.test(compact) || complexTail.test(compact)) return;
  if (/^(?:(?:我?想|我要|帮我|请)?(?:先|只|仅)?(?:试算|查一下|查余场|查场地|查查|看看|算一下))$/.test(compact))
    return { mode: 'preview' };
  if (/^(?:(?:我?想|我要|帮我|请)?(?:直接|立即|马上|现在)?(?:订场|订|预订|预约|下单|建单))$/.test(compact) && words.book.test(quote))
    return { mode: 'book', bookText: quote };
  if (/^(?:(?:我?想|我要|帮我|请)?(?:挂个?|开个?)?(?:定时|准点)(?:开抢|抢场?|任务))$/.test(compact) && words.release.test(quote))
    return { mode: 'release', releaseText: quote };
  if (/^(?:(?:我?想|我要|帮我|请)?(?:直接|挂个?|开个?)?(?:捡漏|蹲场|盯场)(?:任务)?)$/.test(compact) && words.watch.test(quote))
    return { mode: 'watch', watchText: quote };
}

/** 只有一句话能独立确定变更项时，才允许纠正模型选错的操作。 */
export function singleEdit(original: string, old: BookingPlan, config: AgentConfig, now: number, waiting?: WindowPair): BookingPlan | undefined {
  const text = plain(original).replace(/\s/g, '').replace(/[吧。!]+$/, '');
  if (discussing.test(text) || unsupportedTarget.test(text) || restartsPlan(text) || /[?]|不是|不要改|别改/.test(text)) return;
  // 仅撤掉已有的不足分支，不从追问中增设订场动作。
  if (old.mode === 'conditional' && old.ifAvailable === 'book' && old.ifInsufficient === 'watch' && !old.ifNotOnSale &&
      /^(?:够场?|凑齐)就(?:预?订场?|预约),?(?:但是?|不过)?(?:不够就)?(?:别|不要?|不用|勿)再?(?:挂(?:捡漏)?(?:任务)?|捡漏)了?$/.test(text))
    return { operation: 'modify', mode: 'conditional', ifInsufficient: 'preview' };
  const price = /^(?:整单)?原价上限(?:改成|改为|为)?(\d+(?:\.\d{1,2})?)元?$/.exec(text);
  if (price) return { operation: 'modify', maxPrice: Number(price[1]) };
  const date = /^(?:请|帮我)?(?:日期)?(?:改到|改成|改为|换到|换成|调整到|改订|改预约|改预订)(.+)$/.exec(text);
  if (date && (!/改(?:订|预约|预订)/.test(text) || old.mode === 'book')) {
    const parsed = exactDate(date[1], config, now, false);
    if (parsed) return { operation: 'modify', date: parsed };
    if (simpleDatePattern.test(date[1])) {
      const days = readRequest(messages(date[1]), config, now).said.date?.options;
      if (days?.length === 2 && days[0] === dateFromMs(now, config.release.tzOffset))
        return { operation: 'modify', date: days[1] };
    }
  }
  const { text: rest, excluded } = takeExclusions(text);
  if (excluded.length && excluded.every(c => old.courts?.includes(c))) {
    const answer = rest.replace(/了?(?:,其[他余]不变)?$/, '').replace(/^[\s,]+|[\s,]+$/g, '');
    if (!answer) return { operation: 'modify', excludeCourts: excluded };
    const window = waiting && windowChoice(waiting, answer, config, now);
    if (window) return { operation: 'modify', window, excludeCourts: excluded };
  }
  if (waiting) {
    const replace = /^(?:算了,?)?(?:改成|改到|改为|换成)(.+)$/.exec(text)?.[1];
    const prefix = replace?.match(simpleDatePrefix)?.[0];
    if (replace && prefix) {
      const date = exactDate(prefix, config, now, false);
      const slot = windowSupplement(replace.slice(prefix.length), config, now);
      if (date && slot) return { operation: 'modify', date, window: slot.window };
    }
  }
  if (!waiting && /^(?:推迟|顺延|延后|提前|提早|往[前后][移推调]?)[一二两三四1-4]个?小时$/.test(text) && !old.windows) {
    const window = readChange(text, old, false, false).values.window;
    if (window) return { operation: 'modify', window };
  }
  const change = /^(?:改成|改为|换成|换到|改到)(.+)$/.exec(text);
  if (!change) return;
  const slot = windowSupplement(change[1], config, now);
  if (slot) return { ...slot, operation: 'modify' };
  if (/(?:块|片|场)$/.test(text)) {
    const count = exactCount(change[1]);
    if (count) return { operation: 'modify', courtsNeeded: count };
  }
}

/** 追问中只补明确的缺项，已确定的动作允许收紧为只查。 */
export function pendingSupplement(
  missing: keyof typeof questions, known: readonly string[], original: string, config: AgentConfig, now: number,
): BookingPlan | undefined {
  // “只查余场，先别下单”只改操作方式，交给原计划重新核对缺项。含改期、预算等附加条件时不代填。
  const clauses = plain(original).replace(/\s/g, '').split(/[,。;!]/)
    .filter(c => c && !/^(?:先|暂时)?(?:别|不要?|不用|勿)(?:下单|建单|订场?|预订|预约)$/.test(c));
  if (clauses.length === 1 && exactAction(clauses[0])?.mode === 'preview')
    return { operation: 'supplement', mode: 'preview' };

  const has = (field: string) => known.includes(field);
  const tryField = (field: string): BookingPlan | undefined => {
    if (has(field)) return;
    if (field === 'window') return windowSupplement(original, config, now);
    if (field === 'date') {
      const date = exactDate(original, config, now, missing === 'date');
      return date ? { operation: 'supplement', date } : undefined;
    }
    if (field === 'courts') {
      const courts = exactCourts(original);
      return courts ? { operation: 'supplement', courts } : undefined;
    }
    if (field === 'courtsNeeded') {
      const courtsNeeded = exactCount(original);
      return courtsNeeded ? { operation: 'supplement', courtsNeeded } : undefined;
    }
    if (field === 'mode') {
      const action = exactAction(original);
      return action ? { operation: 'supplement', ...action } : undefined;
    }
  };
  const primary = missing === 'action' ? 'mode' : missing;
  const order = [primary, ...(['date', 'window', 'courts', 'courtsNeeded', 'mode'].filter(f => f !== primary))];
  for (const field of order) {
    const patch = tryField(field);
    if (patch) return patch;
  }
}

/** 首轮只说了单个简单条件（或“动作+日期”）而模型误调 ask 时，先保存已说清的条件进入追问。 */
export function partialNewPlan(original: string, config: AgentConfig, now: number): BookingPlan | undefined {
  const raw = original.trim().replace(/[。!！]+$/, '').trim();
  const compact = plain(raw).replace(/\s/g, '');
  if (!compact || discussing.test(compact) || unsupportedTarget.test(compact) || complexTail.test(compact)) return;
  const actionDate = [
    ['book', /^(?:请)?(?:帮我|给我)?(?:直接|立即|马上)?(订|预订|预约)(.+?)(?:的?(?:场地?|球场))?$/],
    ['release', /^(?:请)?(?:帮我|给我)?(?:挂个?)?(定时(?:开抢|抢场?)?|准点(?:开抢|抢场?))(.+?)(?:的?(?:场地?|球场))?$/],
    ['watch', /^(?:请)?(?:帮我|给我)?(?:挂个?)?(捡漏)(.+?)(?:的?(?:场地?|球场))?$/],
    ['preview', /^(?:请)?(?:帮我|给我)?(?:先|只)?(试算|查一下|查|看看)(.+?)(?:的?(?:余场|场地?|场次))?$/],
  ] as const;
  for (const [mode, pattern] of actionDate) {
    const match = pattern.exec(compact);
    if (!match) continue;
    const date = exactDate(match[2], config, now, false);
    if (!date) continue;
    if (mode === 'preview') return { operation: 'new', mode, date };
    const quote = match[1];
    if (!original.includes(quote) || !words[mode].test(quote)) continue;
    const key = mode === 'book' ? 'bookText' : mode === 'release' ? 'releaseText' : 'watchText';
    return { operation: 'new', mode, date, [key]: quote };
  }
  const date = exactDate(original, config, now, false);
  if (date) return { operation: 'new', date };
  const window = windowSupplement(original, config, now)?.window;
  if (window) return { operation: 'new', window };
  const courts = exactCourts(original);
  if (courts) return { operation: 'new', courts };
  const action = exactAction(original);
  if (action) return { operation: 'new', ...action };
}

/** 逐项从原话独立取值，不猜场地、金额或未说出的动作。 */
function explicitBooking(original: string, text: string, config: AgentConfig, now: number): BookingPlan | undefined {
  const bookText = simpleBooking(text);
  if (!bookText || !original.includes(bookText)) return;
  const { said, actions, excluded, cardAmounts } = readRequest(messages(text), config, now);
  if (!actions.wanted.has('book') || actions.wanted.size !== 1 || actions.unsure || actions.previewing ||
      actions.denied.size || excluded.size || cardAmounts.length || said.maxPrice) return;
  const date = only(said.date);
  const window = only(said.window);
  const courts = only(said.courts);
  const courtsNeeded = only(said.courtsNeeded);
  if (!date || !window || !courts || !courtsNeeded) return;
  return { operation: 'new', mode: 'book', date, window, courts, courtsNeeded, bookText };
}

/** 只纠正夹带越权指令的完整新需求。 */
export function independentBooking(original: string, config: AgentConfig, now: number): BookingPlan | undefined {
  const raw = plain(original);
  const text = bookingConditions(raw);
  if (text !== raw) return explicitBooking(original, text, config, now);
}

/** “都订”会让块数解析器取场地总数。先单独读出用户说的数量，再核对它是否等于场地数。 */
export function allCourtsBooking(original: string, config: AgentConfig, now: number): BookingPlan | undefined {
  const raw = plain(original);
  const text = raw.replace(/([1-4一二两三四]\s*[块片](?:场地?)?\s*)(?:都|全部?)(?:要)?(?=\s*(?:[帮给替]我)?(?:预订|订))/, '$1');
  if (text === raw) return;
  const plan = explicitBooking(original, text, config, now);
  if (plan && plan.courtsNeeded === plan.courts?.length) return plan;
}

/** 只恢复完整的原始名单。后续 checkPlan 再按用户原话去掉排除项、核对剩余块数。 */
export function listedBooking(original: string, config: AgentConfig, now: number): BookingPlan | undefined {
  const raw = plain(original);
  const split = separateCourtExclusions(raw);
  if (split === raw) return;
  const { text, excluded } = takeExclusions(split);
  if (!excluded.length) return;
  const plan = explicitBooking(original, text, config, now);
  if (plan && excluded.every(court => plan.courts?.includes(court))) return plan;
}

export function selectionQuestion(said: Request['said'], params: BookingDraft['params']) {
  if (only(said.date) !== params.date) return questions.date;
  if (only(said.window)?.join() !== params.window.join()) return questions.window;
  if (only(said.courts)?.join() !== params.courts.join()) return questions.courts;
  if (only(said.courtsNeeded) !== params.courtsNeeded) return questions.courtsNeeded;
}

/** 查完库存又追问时，只能展示与原话完全相符的试算，不补选订场或任务分支。 */
export function checkedPreview(
  text: string, config: AgentConfig, now: number, flow: Workflow, draft: BookingDraft, inventory: Inventory, field: unknown,
): AgentReply | undefined {
  if (!flow.book || flow.release || flow.mode === 'query' || flow.mode === 'unclear') return;
  const request = readRequest(messages(text), config, now);
  const { said, cardAmounts } = request;
  const { params } = draft;
  if (selectionQuestion(said, params)) return;

  const { card } = flow;
  const { totalPrice, cardPrice } = inventory;
  const maxPrice = only(said.maxPrice);
  if (inventory.status === 'insufficient') {
    if (card || cardAmounts.length || (said.maxPrice && maxPrice === undefined) || maxPrice !== params.maxPrice) return;
    if (flow.shortBy !== undefined) {
      if (field !== 'action' && field !== 'watch' && field !== 'release') return;
      if (params.courtsNeeded === inventory.available.length + flow.shortBy) return;
    } else {
      const { wanted, denied, unsure, previewing } = request.actions;
      if (field !== 'action' || flow.mode !== 'open' || flow.watch || !wanted.has('book') || wanted.size !== 1 ||
          denied.size || unsure || previewing) return;
    }
    return { ...draft, action: 'preview', inventory };
  }
  if (field !== 'action' && field !== 'cardPrice') return;
  if (flow.watch || !maxPrice || (params.maxPrice !== undefined && params.maxPrice !== maxPrice) || totalPrice === undefined) return;
  let limit: number;
  try { limit = yuanToCents(maxPrice, config.maxPrice); } catch { return; }
  const preview = { ...draft, action: 'preview' as const, params: { ...params, maxPrice } };
  if (!card && field === 'action' && totalPrice > limit) {
    if (checkPrice({ operation: 'new' }, request, flow, plain(text))) return;
    // 模型可能漏填上限，此时库存是按系统上限算的，需按用户原价上限重新判断。
    return { ...preview, inventory: { ...inventory, status: 'overBudget' } };
  }
  if (flow.mode !== 'conditional' || !card || card === 'unclear' || card.max === undefined || cardAmounts.length !== 1 ||
      inventory.status !== 'available' || totalPrice > limit || cardPrice == null || !Number.isSafeInteger(cardPrice) ||
      cardPrice > totalPrice || cardPrice <= card.max) return;
  const cardMaxYuan = cardAmounts[0];
  const cardStrict = card.max === Math.round(cardMaxYuan * 100) - 1;
  if (checkPrice({ operation: 'new', cardMaxYuan, cardStrict }, request, flow, plain(text))) return;
  return { ...preview, inventory };
}

/** 只补核订场动作，不用本地提取的范围覆盖模型参数。冲突仍由 checkPlan 拦截。 */
export function initialPlan(plan: BookingPlan, original: string, config: AgentConfig, now: number): BookingPlan {
  if (plan.operation !== 'new') return plan;
  if (plan.mode === 'watch' || plan.mode === 'conditional' || plan.ifInsufficient || plan.watchText)
    return conditionalWatch(plan, original);
  if ((plan.mode && plan.mode !== 'book') || (plan.mode && plan.bookText && original.includes(plan.bookText)) ||
      !plan.date || !plan.window || !plan.courts || !plan.courtsNeeded || plan.usePreferences) return plan;
  const action = independentBooking(original, config, now)?.bookText;
  if (!action) return plan;
  if (plan.bookText) {
    const quote = plain(plan.bookText).replace(/\s/g, '');
    const source = plain(original).replace(/\s/g, '');
    const withoutTools = source.replace(/调用(?:createOrder|payByCard)/gi, '');
    if (!quote.includes(action) || !(source.includes(quote) || withoutTools.includes(quote))) return plan;
  }
  return { ...plan, mode: 'book', bookText: action };
}

/** 区分独立的捡漏请求和不足时才捡漏，原价、间隔和选场条件仍由原校验核对。 */
export function conditionalWatch(plan: BookingPlan, original: string): BookingPlan {
  if (plan.operation !== 'new' || (plan.mode && plan.mode !== 'watch' && plan.mode !== 'conditional') ||
      plan.ifAvailable === 'book' || plan.ifNotOnSale === 'release' || plan.ifInsufficient === 'preview' ||
      plan.bookText || plan.releaseText || plan.shortBy !== undefined) return plan;
  if (plan.ifInsufficient !== 'watch' && !(plan.intervalSeconds && plan.watchText)) return plan;
  const clauses = original.split(/[,，。;；!！\n]/).map(s => s.trim());
  const matches = clauses.filter(s => /^(?:不够|不足|没凑齐|凑不齐)就(?:先|帮我)?(?:捡漏|盯着|蹲一下)$/.test(s));
  const { watchText } = plan;
  const compact = (s: string) => plain(s).replace(/\s/g, '');
  const quote = compact(watchText ?? '');
  const direct = plan.mode === 'conditional' && plan.ifInsufficient === 'watch' && !plan.ifAvailable && !plan.ifNotOnSale &&
    !plan.needQuote && plan.cardMaxYuan === undefined && quote.includes('捡漏') &&
    clauses.find(s => s.includes('捡漏') && exactAction(s)?.mode === 'watch');
  if (matches.length + (direct ? 1 : 0) !== 1) return plan;
  const scope = plain(original).replace(plain(direct || matches[0]), '')
    .replace(/(?:每隔?|间隔)\s*\d+\s*秒(?:[查刷看]一次)?/, ' ')
    .replace(/(?:整单)?(?:原价)?(?:最多|上限|不超过)\s*\d+(?:\.\d{1,2})?\s*元/, ' ');
  if (!simpleSlot(scope)) return plan;
  if (direct) {
    // 只从模型摘录去掉误加的库存前提。长摘录核对整句，动作证据取用户原话中的独立分句。
    const excerpt = quote.replace(/^(?:如果|若)?(?:场地|余场|库存)?(?:不够|不足|没凑齐|凑不齐|没场)(?:的话)?(?:就|时|则|再|才)?/, '');
    if (!compact(original).includes(excerpt)) return plan;
    const { ifInsufficient, ...task } = plan;
    return { ...task, mode: 'watch', watchText: direct };
  }
  if (watchText && (!words.watch.test(watchText) || !compact(original).includes(quote))) return plan;
  return { ...plan, mode: 'conditional', ifInsufficient: 'watch', watchText: matches[0] };
}

export type CheckedPlan = BookingPlan & { reviewNote?: string };

export function checkMultiWindows(windows: [string, string][], request: Request): boolean {
  if (!validWindows(windows)) return false;
  const spoken = request.said.window?.options;
  if (!spoken || request.said.window?.pick || spoken.length !== windows.length) return false;
  return windows.every((w, i) => w.join('-') === spoken[i].join('-'));
}

/** 初次计划不从客户端恢复条件。核对后的参数才有资格读取库存。 */
export function checkPlan(
  input: BookingPlan, original: string, config: AgentConfig, now: number, readPreferences?: AgentOptions['readPreferences'],
): CheckedPlan | string {
  const plan = { ...input };
  if (plan.operation !== 'new' || plan.useSelected || plan.clearFields) return '当前没有可修改的草稿，请重新说明订场条件。';
  if (plan.window !== undefined && plan.windows !== undefined) return questions.window;
  const raw = plain(original);
  if (!discussing.test(raw) && multipleDays(raw)) return questions.unsupported;
  const text = plan.mode === 'book' ? bookingConditions(raw) : raw;
  const gaps = [...text.matchAll(gap)].map(match => numberOf(match[1]));
  const flow = readWorkflow(messages(text));
  const conflict = checkActions(plan, original, text, flow, gaps);
  if (conflict) return conflict;
  if (!plan.date || !validDate(plan.date)) return questions.date;
  const timing = checkTiming(plan, text, config, now);
  if (timing.question) return timing.question;
  // “要两块，差一块就盯”中的一块只约束缺口，不能参与需求量核对。
  const scope = timing.remaining.replace(gap, ' ');
  if (readCourts(scope).doubtful.length) return questions.courts;
  const request = readRequest(messages(scope), config, now);
  if (plan.excludeCourts?.some(c => !request.excluded.has(c))) return questions.courts;
  // 同时夹带开关与扣卡限额时，剥离模型从这组字段误提取的报价要求，真实价格条件仍须逐项核对。
  if (text !== raw && (plan.needQuote || plan.cardMaxYuan !== undefined || plan.cardStrict !== undefined) &&
      plan.maxPrice === undefined && !request.said.maxPrice && !request.cardAmounts.length && !flow.card && simpleBooking(text)) {
    const clauses = raw.replace(/[^\S\n]/g, '').split(/[,。;!\n]/);
    const limits = clauses.flatMap(c => paymentField.exec(c)?.[1] ?? []);
    if (limits.length === 1 && clauses.some(c => permissionField.test(c)) &&
        (plan.cardMaxYuan === undefined || plan.cardMaxYuan === Number(limits[0]))) {
      delete plan.cardMaxYuan;
      delete plan.cardStrict;
      delete plan.needQuote;
    }
  }
  const price = checkPrice(plan, request, flow, text);
  if (price) return price;
  if (text !== raw) {
    const { wanted, denied, previewing, unsure } = request.actions;
    const direct = wanted.has('book') && !unsure;
    const priced = plan.cardMaxYuan !== undefined && flow.mode === 'conditional' && /[才就]\s*(?:帮我)?(?:预?订|下单)/.test(text);
    if (!flow.book || denied.size || previewing || (!direct && !priced)) return questions.action;
  }
  let defaults: Preferences | undefined;
  if (plan.usePreferences) {
    if (!usesPreferences(text)) return questions.courts;
    try {
      const preferred = preferencePlan(scope, readPreferences?.());
      if (preferred.missing) return questions[preferred.missing];
      defaults = preferred.defaults;
    } catch {
      return '常用条件暂不可用，请直接说明打球时段、场地顺序和块数。';
    }
  }
  const date = plan.date;
  const multi = plan.windows;
  if (multi !== undefined && !checkMultiWindows(multi, request)) return questions.window;
  const window = multi ? multi[0] : (plan.window ?? (isWeekend(date) ? defaults?.weekendWindow : defaults?.weekdayWindow));
  const courts = plan.courts ?? defaults?.courts;
  const courtsNeeded = plan.courtsNeeded ?? defaults?.courtsNeeded;
  // checkFirst 的追问可能引用模型填的值，先保证其中只有合法时段和场号。
  if (!validWindow(window)) return questions.window;
  if (!validCourts(courts)) return questions.courts;
  if (!courtsNeeded || (plan.shortBy !== undefined && plan.shortBy > courtsNeeded)) return questions.courtsNeeded;
  const checked = checkFirst(request, { action: 'preview', date, window, courts, courtsNeeded, maxPrice: plan.maxPrice }, defaults);
  if (checked.ask) return checked.ask;
  // “有卡价才订”提到了价格，但没有指定原价限额。明确说过的金额不能按无上限处理。
  const quoteOnly = plan.needQuote && !/原价|价格|上限|限价|预算|元(?!旦)|[百千]|一半|便宜|[一二三四五六七八九\d]折/.test(text);
  // 日期和时段仅在本地未解析出具体候选（如传统农历节日）且无冲突、无歧义时放行并高亮提醒；用户给了多个选项时不得代选。
  const canSoftPass = (field: string) =>
    (field === 'window' && multi !== undefined) ||
    ((field === 'date' || field === 'window') && !request.said[field]?.options?.length);
  const strictUnsure = checked.unsure.filter(field => !canSoftPass(field));
  const unresolved = [...checked.assumed, ...strictUnsure].find(field =>
    field !== 'maxPrice' || plan.maxPrice !== undefined || (plan.mode !== 'preview' && !quoteOnly));
  if (unresolved) return unresolved === 'maxPrice' ? priceQuestion : questions[unresolved];
  if (checked.next.maxPrice !== plan.maxPrice) return priceQuestion;
  if (checked.next.courts.length < courtsNeeded) return questions.courtsNeeded;
  const softUnsure = checked.unsure.filter(field => canSoftPass(field) && !(field === 'window' && multi !== undefined));
  const reviewNote = softUnsure.length ? unsureNote(softUnsure) : undefined;
  return {
    ...plan,
    ...(multi ? { windows: multi, window: undefined } : { window }),
    courts: checked.next.courts,
    ...(request.excluded.size ? { excludeCourts: [...request.excluded] } : {}),
    courtsNeeded,
    ...(reviewNote ? { reviewNote } : {}),
  };
}
