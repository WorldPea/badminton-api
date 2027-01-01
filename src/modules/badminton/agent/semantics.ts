import { addDays, formatMs, isWeekend } from '../../../shared/time.ts';
import { validDate } from './draft.ts';
import { plain, readCourts, startsOver, unitPrice, type Preferences } from './preferences.ts';
import { questions } from './prompt.ts';
import type { AgentConfig, BookingAction, BookingParams } from './types.ts';

/**
 * 从用户原话识别选场条件。readChange() 识别一条消息点名了什么，供修改旧草稿。
 * readRequest() 按先后合并整段对话，checkFirst() 用它核对第一份草稿，不一致时追问，不替用户改写。
 */

export type Conditions = Pick<BookingParams, 'date' | 'window' | 'courts' | 'courtsNeeded' | 'maxPrice' | 'daysBefore' | 'at' | 'until'> &
  { intervalSeconds?: number };
export type Field = keyof Conditions;
export type DraftInput = Conditions & { action: BookingAction };

export const priceQuestion = '这个金额指整单原价上限，还是卡价条件？请写明，例如“原价上限 400 元”或“整单卡价不超过 380 元”。';

/** 缺口只约束捡漏分支，“要两块，差一块才盯”中的一块不能覆盖需求量。 */
export const watchGap = /(?:^|[,。;!\n])\s*(?:正好|恰好|刚好|只)?(?:差|缺|少)\s*([一二两三四1-4])\s*(?:块|片|个场)(?=\s*(?:才|就|再)(?:帮我)?(?:挂)?(?:捡漏|盯|蹲))/;

const court = '[ABV]\\s*(?:10|[1-9])(?!\\d)';
const courtList = `${court}(?:[\\s、,和与及/>›]*${court})*`;
const holidays: Record<string, string> = {
  元旦: '01-01', 妇女节: '03-08', 劳动节: '05-01', 五一: '05-01', 青年节: '05-04', 儿童节: '06-01',
  建军节: '08-01', 教师节: '09-10', 国庆节: '10-01', 国庆: '10-01', 双十一: '11-11',
  平安夜: '12-24', 圣诞节: '12-25', 圣诞: '12-25', 跨年夜: '12-31', 跨年: '12-31',
};
const holiday = new RegExp(Object.keys(holidays).join('|'));
const dayNumber = '(?:\\d{1,2}|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])';
const dayRange = `(?:[一二两三四五六七八九]{2}|${dayNumber}\\s?[-–—~到至、]\\s?${dayNumber})\\s?天`;
const vagueDate = new RegExp(`(?:再过\\s?${dayRange}|${dayRange}[之以]?后)`);
const calendarDay = `(?:(?:[今明]年|\\d{4}年)?(?:${holiday.source})(?:[那这]周(?:的?(?:周|星期|礼拜))?[一二三四五六日天末]|那天|当天)?`
  + `|(?<!下)下个?月的?\\s?${dayNumber}\\s?[日号]|再过\\s?${dayNumber}\\s?天|(?<![\\d.第一二两三四五六七八九十几半])${dayNumber}\\s?天[之以]?后`
  + `|(?<![\\d个上下])(?:[本这下]个?月底?|月底)的?最后一天)`;
/** “查一下周六”里的“下”不属于日期。 */
const day = '(?:\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}\\s*月\\s*\\d{1,2}\\s*[日号]?|\\d{1,2}\\s*[日号]|\\d{1,2}/\\d{1,2}' +
  '|大后天|[今明后][天晚早]|' + vagueDate.source + '|' + calendarDay + '|(?:(?<!一)[本这下]+个?)?(?:周|星期|礼拜)[一二三四五六日天末]|(?<!一)[本这下]周)';
const period = '(?:凌晨|早上?|上午|中午|下午|傍晚|晚上?)';
const hour = '(?:\\d{1,2}|[一二两三四五六七八九十]{1,3})';
const clock = `(?:${period}\\s*)?${hour}\\s*(?::\\d{2}|点半?)`;
const range = '\\d{1,2}\\s*(?::00|点)?\\s*[-–—~到至]\\s*\\d{1,2}(?!\\d)\\s*(?::00|点)?';
const nouns = '(?:其他|其它|其余|别的|剩下|场地|顺序|块数|数量|日期|时间|时段|价格|原价|卡价|扣卡|上限|限额|预算|条件|间隔|截止|[和与及、的都也]|全部)+';
const adjust = '(?:改|换|调|设)?(?:成|为|到|至|在)?\\s*';

const count: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4 };
const codes = (text: string) => (text.match(new RegExp(court, 'gi')) ?? []).map(c => c.replace(/\s/g, '').toUpperCase());
export const unique = <T>(items: T[]) => [...new Set(items)];

const cardTopic = '(?:卡|会员价|折后|打折|扣|付款|支付|实付|到手)';
const originalTopic = '(?:原价|全价)';
const priceLabel = '(?:上限|预算|限额|限价|总价|价格|价钱)';
const limit = `(?:${priceLabel}|${cardTopic}|${originalTopic}|不超过?|别超过?|超过|最[多高]|至多|控制在|低于|小于|少于|不到|不[高大]于|[<≤¥])`;
/** 排除日期、钟点、秒数、块数等其他用途的数字。 */
const amount = '(?<![\\d.])(?![1-4]\\s*块(?!钱))(\\d+(?:\\.\\d+)?)(?![\\d.])(?!\\s*[片天点秒小个场次折%月日号:/])(?!\\s*[-–—~到至]\\s*\\d{1,2}(?!\\d))' +
  '((?:\\s*(?:元(?!旦)|块钱?))?(?:\\s*(?:以内|以下|之内|封顶))?)';
const priceWords = new RegExp(`整单|总计|合计|${originalTopic}|${priceLabel}|不超过|别超过?|超过|最[多高]|至多|控制在|低于|小于|以内|以下|之内|封顶|[降升¥]|元(?!旦)`, 'g');
const noLimit = new RegExp(`没限定原价|不限价|不限(?:制)?(?:整单|原价|的)*${priceLabel}|(?:取消|去掉|不设|别设|不要|没有?)(?:整单|原价|的)*${priceLabel}|(?:${priceLabel}|原价)(?:就|都)?(?:取消|去掉|不要|不设|不限)(?=了|吧|[\\s,。;!]|$)`);
const cardWords = /卡后?价|会员价|折[后扣]价?|打折|储值卡|会员卡|[扣刷用]卡|扣款|付款|支付|实付|到手价?|报价|自动|卡/g;

/** 金额前最近的说法是“每块、每小时、一块原价”时是单价，不能当成整单金额。 */
const perUnit = /每|单[价块场]|人均|[一1]\s?[块片](?=(?:场地?)?的?\s?(?:原价|价|不超|别超|最[多高]))/g;
const inTotal = /整单|总|合计|一共|[两二三四2-4]\s?[块片]/g;
const lastIndex = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].at(-1)?.index ?? -1;

/** 离金额最近的说法决定归属。“原价和卡价都……”同时涉及两者。 */
function topicOf(text: string): 'original' | 'card' | 'both' | undefined {
  const last = (topic: string) => [...text.matchAll(new RegExp(topic, 'g'))].at(-1)?.index ?? -1;
  const card = last(cardTopic);
  const original = last(originalTopic);
  if (card < 0 && original < 0) return undefined;
  const and = '[^\\d,。;]{0,3}[和与及跟、/或][^\\d,。;]{0,3}';
  if (new RegExp(`${originalTopic}${and}${cardTopic}|${cardTopic}${and}${originalTopic}`).test(text)) return 'both';
  return card > original ? 'card' : 'original';
}

/**
 * 逐个判断金额属于原价上限还是卡价、扣卡条件。这里只取原价，卡价条件由单次决策核对。
 * seen 表示对话里已出现过卡价金额，此后没写明的金额不再默认算原价。answering 表示正在回答卡价追问。
 * capped 表示已有原价上限，“降到 350 吧”就是在改它。
 */
export function readPrices(text: string, seen: boolean, answering = false, capped = false) {
  const original: number[] = [];
  const cardAmounts: number[] = [];
  const blocks: number[] = [];
  const found = { original, cardAmounts, blocks, hourlyTotal: undefined as number | undefined, mentioned: false, removed: false, unclear: false, rest: '' };
  const cardAmount = new RegExp(`${cardTopic}[^\\d,。;]{0,12}${amount}`);
  const clauses = text.split(/(?<=[,。;!?\n])/);
  let last: ReturnType<typeof topicOf> = capped ? 'original' : undefined;
  found.rest = clauses.map((clause, i) => {
    const later = clauses.slice(i + 1).join('');
    let from = 0;
    let owner: ReturnType<typeof topicOf>;
    let rest = '';
    for (const m of clause.matchAll(new RegExp(amount, 'g'))) {
      const before = clause.slice(from, m.index);
      const correction = last && /^(?:才对|才是)/.test(clause.slice(m.index + m[0].length));
      const chained = correction || ((owner || (last && m[1].length > 2)) && /^[^\d]{0,3}[改换调降提变升到]/.test(before));
      if (!m[2].replace(/\s|块$/g, '') && !chained && !new RegExp(`${limit}[^\\d]{0,10}$`).test(before)) continue;
      const end = m.index + m[0].length;
      const after = clause.slice(end) + later;
      const labelled = new RegExp(priceLabel).test(before);
      let topic = topicOf(before) ?? (chained && !labelled ? owner ?? last : undefined);
      if (!topic) {
        const following = new RegExp(`^\\s*(?:的|是|算|指)?\\s*(?:整单|合计)?\\s*${cardTopic}`).test(after) && !labelled;
        if (answering || (following && !cardAmount.test(after))) topic = 'card';
        // 后文的卡价另有金额时，这里才能按原价理解，例如“上限 500，卡价不超过 380”。
        else if (/整单总价/.test(before) && !owner) topic = 'original';
        else if (seen || owner || (new RegExp(cardTopic).test(after) && !cardAmount.test(after))) found.unclear = true;
        else topic = 'original';
      }
      if (topic === 'original' || topic === 'both') {
        found.mentioned = true;
        const said = clause.slice(0, m.index);
        if (chained) original.pop();
        // “低于 400”不含 400，按分减一，与卡价条件一致。
        const cents = Math.round(Number(m[1]) * 100) - (/(?:(?<!不)(?:低于|小于|少于)|不到|<)\s?$/.test(before) ? 1 : 0);
        if (lastIndex(said, perUnit) <= lastIndex(said, inTotal)) original.push(cents / 100);
        else if (/(?:合计|总计|整单)每小时/.test(said)) found.hourlyTotal = cents;
      }
      if (topic === 'card' || topic === 'both') cardAmounts.push(Number(m[1]));
      owner = topic ?? owner;
      last = owner ?? last;
      rest += before + ' ';
      from = end;
    }
    if (last === 'original' && /^\s?不限了/.test(clause)) {
      original.length = 0;
      found.mentioned = found.removed = true;
    }
    const tail = clause.slice(from);
    const topic = topicOf(clause);
    const labelled = new RegExp(`${priceLabel}|${originalTopic}`).test(tail);
    if (!owner && !found.unclear && labelled && topic !== 'card' && !/多少|吗|呢/.test(clause)) {
      if (topic === undefined && seen) found.unclear = true;
      else if (topic !== 'both') {
        found.mentioned = true;
        found.removed ||= noLimit.test(clause);
      }
    }
    rest += tail;
    const aboutCard = new RegExp(cardTopic).test(clause.replace(/不(?:要|用)?[扣刷用]卡/g, ''));
    seen ||= aboutCard;
    if (aboutCard) {
      // “一块卡价不超过 190”里的块数只是在说明价格，写明“订一块”“改成一块”才是改块数。
      rest = rest.replace(/(?<!(?:[订要约抢来加减少多再]|[改换]成|改为)\s*)(?<![\d.第])([一二两三四1-4])\s*[块片](?!钱)(?:场地?)?/g,
        (_all, n: string) => { blocks.push(count[n] ?? Number(n)); return ' '; });
    }
    if (owner || labelled) rest = rest.replace(priceWords, ' ');
    return owner === 'card' || owner === 'both' ? rest.replace(cardWords, ' ') : rest;
  }).join('');
  return found;
}

function changedCourts(text: string, typed: string[], old: string[]): string[] | undefined {
  // 涉及先后调整时，单凭场号无法确定完整顺序。
  if (/优先|先|前面|最前|反过来|倒/.test(text)) return undefined;
  const match = (pattern: string) => {
    const found = text.match(new RegExp(pattern, 'i'))?.slice(1).map(codes);
    // 一句话里还有其他场号时交给模型理解。
    return found && found.flat().length === typed.length ? found : undefined;
  };
  const swap = match(`(${courtList})\\s*(?:换成|改成|改为|替换成)\\s*(${courtList})`);
  if (swap) {
    const [from, to] = swap;
    if (from.some(c => !old.includes(c))) return undefined;
    return unique(old.flatMap(c => c === from[0] ? to : from.includes(c) ? [] : [c]));
  }
  const removed = match(`(?:不要|别要|去掉|去除|排除|除了|删掉|删除)\\s*(${courtList})`) ?? match(`(${courtList})\\s*(?:不要|去掉|删掉)`);
  if (removed) return old.filter(c => !removed[0].includes(c));
  const added = match(`(?:加上|增加|添加|再加|补上)\\s*(${courtList})`);
  if (added) return unique([...old, ...added[0]]);
  return match(`(?:换成|改成|改为|只要|只用|只订|按)\\s*(${courtList})`)?.[0];
}

/**
 * 从最新一条消息识别用户点名的条件。fields 决定哪些字段可以变，values 是能直接读出的新值。
 * complete 表示整句都已识别，可以不经模型直接修改旧草稿。
 */
export function readChange(
  message: string, old: { window?: [string, string]; courts?: string[]; courtsNeeded?: number; maxPrice?: number; selected?: string[] }, cardSeen: boolean, answering: boolean,
) {
  const fields = new Set<Field>();
  const values: Partial<Conditions> = {};
  const text = plain(message);
  let rest = text;
  const take = (pattern: string) => {
    const regex = new RegExp(pattern, 'gi');
    const found = [...rest.matchAll(regex)];
    rest = rest.replace(regex, ' ');
    return found;
  };
  const mention = <F extends Field>(field: F, found: Conditions[F][]) => {
    fields.add(field);
    if (unique(found).length === 1) values[field] = found[0];
  };

  // “场地顺序不变”提到了字段，却是在要求保留。
  const same = '(?:不变|别动|不动|不要动|不改|别改|不用改|不要改|照旧|一样|保留)';
  const unchanged = take(`${nouns}(?:保持)?${same}|(?:保持|保留|不改|别改|不要改|别动|不动)${nouns}(?:不变)?`).join();

  // “便宜一点”这类说法不是钟点，“从 400 改成 350”只看新值。
  take('(?:便宜|贵|快|慢|少|多|高|低|宽|短|长|密|勤|有)[了一]?点(?![到半钟])');
  take(`从(?:(?!${court})[^,。;])*?(?=改|换|调|降|变|提[高到升])`);

  const typed = codes(rest);
  const quoted = !typed.length && !/换|不要|别|除/.test(rest)
    ? take('(?:(?:(?:刚才|刚刚|上次|之前|前面|上面)(?:[选查看试算]+[中到好]?)?|[选命]中)的?[这那]?|[这那])' +
      '\\s*([一二两三四1-4几些])?\\s*(?:块|片|组|场地)(?:场地?)?')[0]
    : undefined;

  if (typed.length || /(?<![块片个]\s*)场地|场号|[ABV]\s*区|顺序|优先|VIP|换场/i.test(rest)) {
    const next = typed.length && old.courts ? changedCourts(rest, typed, old.courts) : undefined;
    mention('courts', next ? [next] : []);
    take(courtList);
  }

  const seconds = take('(?:(?:每隔?|间隔|轮询)[^\\d,。;]{0,6}?)?(\\d+)\\s*秒(?:钟)?(?:[查刷]新?)?(?:一次)?').map(m => Number(m[1]));
  if (seconds.length || /间隔|轮询|频率|秒|每.{0,3}分钟/.test(rest)) mention('intervalSeconds', seconds);

  // 说了哪一种价格不变，没写明的金额就只可能是另一种。原价不变时仍须写明，不能猜成卡价。
  const originalKept = /原价|上限|限额|预算|价格/.test(unchanged);
  const seen = originalKept || (cardSeen && !/卡/.test(unchanged));
  const prices = readPrices(rest, seen, answering, !seen && old.maxPrice !== undefined);
  ({ rest } = prices);
  if (prices.mentioned) mention('maxPrice', prices.original);

  // 开抢和截止时刻里也有日期与钟点，先取走，避免误认作改了打球日期或时段。
  if (/提前.{0,4}天/.test(rest)) fields.add('daysBefore');
  if (/开抢|开售/.test(rest)) fields.add('at');
  if (/[盯捡].{0,4}小时/.test(rest) || new RegExp(`截止|(?:[盯捡]|捡漏)到\\s*(?:${day}|${clock})`).test(rest)) fields.add('until');
  const task = rest;
  take(`(?:${calendarDay}\\s?)?${clock}\\s*(?:开抢|开售|开始抢)|(?:开抢|开售)(?:时间|时刻|改|换|调|设|在)${adjust}(?:${day})?\\s*(?:${clock})|提前\\s*[^\\s天]{1,2}\\s*天`);
  take(`(?:截止|[盯捡]到|捡漏到)(?:时间|时刻)?${adjust}(?:${day})?\\s*(?:${clock}|${period})?|(?:${day})?\\s*(?:${clock})\\s*(?:截止|停止)`);

  const slots = rest;
  const days = take(day);
  const ranges = take(range).map(m => m[0]);
  const isDate = (text: string) => Number(text.match(/\d+/g)![1]) > 24;
  if (days.length || ranges.some(isDate) || /\d{1,2}-\d{1,2}\s+\d{1,2}/.test(text) || /日期|换.{0,2}天|第二天|[前后]一天/.test(rest)) fields.add('date');
  if (ranges.some(r => !isDate(r)) || days.some(d => /[晚早]$/.test(d[0])) || new RegExp(clock).test(rest) ||
      /时段|[上下]午|中午|早上|晚上|晚场|(?<![盯捡].{0,4})小时|[早晚]一?点|推迟|顺延|延后|提早|提前/.test(rest)) {
    const [start, end] = ranges.length === 1 ? ranges[0].match(/\d{1,2}/g)!.map(Number).filter(n => n) : [];
    const shift = !ranges.length && old.window
      ? /^(?:.*?(?:推迟|顺延|延后|往后(?:移|推|调)?|(?<!今|明|后)晚)|(?<early>.*?(?:提早|提前|往前(?:移|推|调)?|(?<!今|明)早)))\s*([1-4一二两三四])\s*个?小时/.exec(rest)
      : null;
    const shifted = shift && old.window ? (() => {
      const delta = (shift.groups?.early ? -1 : 1) * (count[shift[2]] ?? Number(shift[2]));
      const next: [string, string] = [
        String(Number(old.window[0].slice(0, 2)) + delta).padStart(2, '0') + ':00',
        String(Number(old.window[1].slice(0, 2)) + delta).padStart(2, '0') + ':00',
      ];
      return /^(0[89]|1\d|2[0-3]):00$/.test(next[0]) && /^(0[89]|1\d|2[0-3]):00$/.test(next[1]) && next[0] < next[1] ? next : undefined;
    })() : undefined;
    if (shift) take('(?:推迟|顺延|延后|提早|提前|往[前后](?:移|推|调)?|[早晚])\\s*[1-4一二两三四]\\s*个?小时');
    // 小于 13 的钟点可能指上午或晚上，由模型结合上下文判断。
    mention('window', shifted ? [shifted] : start >= 13 && end <= 23 && !new RegExp(clock).test(rest) ? [[`${start}:00`, `${end}:00`]] : []);
  }

  rest = rest.replace(watchGap, ',');
  const counting = rest;
  const relative = /加|多|少|减|再/.test(rest);
  const blocks = take('(?<![\\d.第])([一二两三四1-4])\\s*(?:块|片|个?场(?![次馆球]))(?!钱)(?:场地?)?').map(m => count[m[1]] ?? Number(m[1]));
  if (blocks.length || /块数|几块|\d\s*[块片]|单场|双场/.test(rest)) mention('courtsNeeded', relative ? [] : blocks);

  const actions = new Set<BookingAction>();
  if (/(?<!不|别|不要|不用|[不别]挂|不要挂)(?:捡漏|盯)/.test(task)) actions.add('watch');
  if (/定时|抢/.test(task)) actions.add('release');
  if (/试算|[查看]|余场|卡价|多少钱|还有吗/.test(task)) actions.add('preview');
  if (/(?<!不|别|不要|不用)(?:预约|下单|订(?!单))/.test(task)) actions.add('book');

  // 同时另给场地或块数时，以明确给出的条件为准。
  const reference = quoted && !fields.has('courts') && !fields.has('courtsNeeded') ? quoted : undefined;
  let selection = true;
  if (reference) {
    const selected = old.selected ?? [];
    const word = reference[1] ?? (/[块片]/.test(reference[0]) ? '一' : '些');
    selection = selected.length > 0 && (/[几些]/.test(word) || (count[word] ?? Number(word)) === selected.length);
    mention('courts', [[...selected]]);
    mention('courtsNeeded', [selected.length]);
  }

  const filler = /只|仅|就|请|帮|把|将|给|我|要|想|改|换|调|整|设|置|成|为|到|的|吧|一下|了|方案|间隔|时间|时段|时刻|块数|场地|按|顺序|去掉|排除|加上|增加|不要(?=\s|$)|挂|(?:捡漏|定时抢场|定时|抢场)(?:任务)?|预约|下单|订(?!单)|[\s,。;!、:]/g;
  // 没写明动作的“两块卡价……”与草稿块数不同时，不能替用户决定要不要改块数。
  const blocksUnclear = !fields.has('courtsNeeded') && prices.blocks.some(n => n !== old.courtsNeeded);
  const complete = !prices.cardAmounts.length && actions.size < 2 && fields.size + actions.size > 0 && (!reference || actions.size === 1) &&
    [...fields].every(f => values[f] !== undefined) && !rest.replace(filler, '');
  return {
    fields, values, actions, complete, typed, prices, blocksUnclear, text, reference: Boolean(reference), selection,
    /** 以下供首轮核对：取走场号、金额和开抢截止时刻后的文字，取走日期后的文字，说到的块数，以及动作所在的文字。 */
    slots, counting, blocks, task,
  };
}

// ---- 首轮核对 ----

type Window = [string, string];

/**
 * 用户对某一项的说法。options 是读得出的值，pick 表示几个值里必须由用户选定一个。
 * ok 只判断草稿是否落在说过的范围 label 内，part 表示只说了一部分，例如只说下午。全部省略时说过但读不出，由模型理解。
 */
type Said<T> = { options?: T[]; pick?: boolean; ok?: (value: T) => boolean; label?: string; part?: boolean };
type Values = { date: string; window: Window; courts: string[]; courtsNeeded: number; maxPrice: number | undefined };
type Item = keyof Values;

export type Request = {
  said: { [F in Item]?: Said<Values[F]> };
  /** 排除的场号或“A区”，以及排除整个区之后又单独点名的场号。 */
  excluded: Set<string>;
  named: Set<string>;
  /** 说过的卡价或扣卡金额，不能当作原价。 */
  cardAmounts: number[];
  /** 是否已经就金额归属追问过。 */
  priceAsked: boolean;
  /** 已请用户确认过的项目。answered 表示紧接着的回答里读出了值。 */
  confirmed: { [F in Item]?: { text: string; answered: boolean } };
  /** 肯定要求的任务或订场动作。unsure 表示还有提问、否定等说不准的话，previewing 表示要求查询或试算。 */
  actions: { wanted: Set<BookingAction>; denied: Set<BookingAction>; unsure: boolean; previewing: boolean; asked: boolean };
};

const required = ['date', 'window', 'courts', 'courtsNeeded'] as const;
const items: Item[] = [...required, 'maxPrice'];
const names: Record<Item, string> = { date: '日期', window: '时段', courts: '场地', courtsNeeded: '块数', maxPrice: '原价上限' };

const dayOfWeek = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
const show: { [F in Item]: (value: Values[F]) => string } = {
  date: d => `${d}（周${'日一二三四五六'[dayOfWeek(d)]}）`, window: w => w.join('–'), courts: c => c.join('、'),
  courtsNeeded: n => `${n} 块`, maxPrice: p => p === undefined ? '不设上限' : `${p} 元`,
};
/** 两种理解都写成 readRequest() 能读懂的说法，用户照抄其中一个就能答清。 */
const confirmation = (item: Item, choices: string[]) => `${names[item]}请确认：${unique(choices).map(c => '是 ' + c).join('，还')}？`;
const offered = (question: string, choice: string) => question.split(/：|，还|？/).includes('是 ' + choice);

/** 把一个日期说法换算成日期。今天正好是所说的星期时，今天和下周同日都有可能。算不出时返回空数组。 */
function datesOf(token: string, today: string): string[] {
  const n = (token.match(/\d+/g) ?? []).map(Number);
  const date = (y: number, m: number, d: number) => [y, m, d].map(v => String(v).padStart(2, '0')).join('-');
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7)) - 1;
  const inMonth = (i: number, d: number) => date(year + Math.floor((month + i) / 12), (month + i) % 12 + 1, d);
  const nameOfDay = token.match(holiday)?.[0];
  if (nameOfDay) {
    // 先定位节日所在的自然周，再按目标日选年份。元旦那周的周一可能在上一年。
    const fixed = /^(?:[今明]年|\d{4}年)/.test(token);
    const first = fixed ? (n[0] ?? (token.startsWith('明') ? year + 1 : year)) : year - 1;
    for (let y = first; y <= (fixed ? first : year + 1); y++) {
      const anchor = String(y).padStart(4, '0') + '-' + holidays[nameOfDay];
      if (!token.includes('周')) {
        if (fixed || anchor >= today) return [anchor];
        continue;
      }
      const monday = addDays(anchor, -((dayOfWeek(anchor) + 6) % 7));
      // 节日所在周尚未结束时，已过的周内日也属于这一周，不能跳到下一年。
      if (!fixed && addDays(monday, 6) < today) continue;
      if (token.endsWith('末')) return [addDays(monday, 5), addDays(monday, 6)];
      return [addDays(monday, '一二三四五六日'.indexOf(token.endsWith('天') ? '日' : token.slice(-1)))];
    }
    return [];
  }
  if (token.endsWith('最后一天')) return [addDays(inMonth(token.startsWith('下') ? 2 : 1, 1), -1)];
  if (/^下个?月/.test(token)) return [inMonth(1, numberOf(token.replace(/^下个?月的?|[日号]|\s/g, '')))].filter(validDate);
  if (token.startsWith('再过') || /天[之以]?后$/.test(token)) return [addDays(today, numberOf(token.replace(/^再过|天.*$/g, '').trim()))];
  if (n.length === 3) return [date(n[0], n[1], n[2])].filter(validDate);
  if (n.length === 2) {
    // 没写年份时取接下来半年内的那一天，否则按今年算，过去的日期由草稿校验拦下。
    const dates = [year, year + 1].map(y => date(y, n[0], n[1])).filter(validDate);
    return dates.filter(d => d >= today && d <= addDays(today, 180)).concat(dates).slice(0, 1);
  }
  if (n.length === 1) {
    return [0, 1, 2].map(i => inMonth(i, n[0]))
      .filter(d => validDate(d) && d >= today).slice(0, 1);
  }
  const offset = ['今', '明', '后', '大'].indexOf(token[0]);
  if (offset >= 0) return [addDays(today, offset)];
  const [, prefix, name] = token.match(/^((?:[本这下]+个?)?)(?:周|星期|礼拜)(.)$/) ?? [];
  if (!name) return [];
  const monday = addDays(today, -((dayOfWeek(today) + 6) % 7));
  const days = name === '末' ? [5, 6] : ['一二三四五六日'.indexOf(name === '天' ? '日' : name)];
  if (prefix) return days.map(d => addDays(monday, d + 7 * (prefix.match(/下/g)?.length ?? 0)));
  return days.flatMap(d => {
    const next = addDays(monday, d);
    return next < today ? [addDays(next, 7)] : next === today ? [next, addDays(next, 7)] : [next];
  });
}

const dayPart = '(?:凌晨|早上?|上午|中午|下午|午后|傍晚|白天|晚[上场]?|夜[场里])';
/** 只看开始时刻，“下午四点到七点”仍算下午。 */
const dayParts: [RegExp, (start: number) => boolean][] = [
  [/凌晨/, h => h < 6], [/早|上午/, h => h >= 5 && h < 12], [/中午/, h => h >= 11 && h <= 13],
  [/下午|午后/, h => h >= 12 && h <= 18], [/傍晚/, h => h >= 16 && h <= 19], [/白天/, h => h >= 6 && h < 18], [/晚|夜/, h => h >= 17],
];
const inPart = (part: string, start: number) => dayParts.find(([pattern]) => pattern.test(part))![1](start);

/** 日期或时段后面、前面的否定。说不清是否在否定时不算。 */
const refused = '(?:没空|没时间|不行|不要|不可以|有事|不方便|去不了|不打|不考虑|不想|算了)';
const refusing = /(?:不要|不是|不想要?|不考虑|除了?|别)[在订选约打]?\s?$/;
/** 只能由模型推算的日期说法。 */
const relative = /[前后]一天|第.天|天[之以]?后|再过|那[周天]/;
const festival = /[今明后]儿|节|夜|跨年|除夕|大?年初[一二三四五六七]|元宵|清明|端午|七夕|中秋|重阳|月[底初末]|年底|假|[一二三四五六七八九十]\s?[月日号]/;
const correcting = /改|换|不对|说错|打错|应该是|才对|算了|原本|本来|原来/;

function readDate(source: string, today: string): Said<string> | undefined {
  // 先识别完整的天数范围，避免把“2到3天后”拆成打球时段或精确日期。
  if (vagueDate.test(source)) return { part: true, ok: () => false };
  const offset = source.match(/(元旦|大后天|[今明后]天)的?([前后])一天/);
  if (offset && source.match(new RegExp(day, 'g'))?.length === 1) {
    return { options: datesOf(offset[1], today).map(date => addDays(date, offset[2] === '前' ? -1 : 1)) };
  }
  // “再过三天”“月底最后一天”等完整日期不要拆成“再过”“后一天”等依赖上下文的片段。
  if (/上个?月|下下个?月|后年/.test(source) || relative.test(source.replace(new RegExp(calendarDay, 'g'), ' '))) return {};
  type Token = { text: string; options: string[]; week: boolean; index: number; end: number };
  let tokens = [...source.matchAll(new RegExp(day, 'g'))].map((m): Token =>
    ({ text: m[0].trim(), options: datesOf(m[0].trim(), today), week: /周|星期|礼拜/.test(m[0]) && !holiday.test(m[0]), index: m.index, end: m.index + m[0].length }))
    .filter(t => !refusing.test(source.slice(0, t.index)) && !new RegExp(`^[^,。;\\d上下早晚午]{0,6}${refused}`).test(source.slice(t.end)));
  // “明天帮我抢周日的”里的明天不是打球日期。
  if (tokens.length > 1) tokens = tokens.filter(t => t.week || !/^\s?(?:帮|给我|替我|先)/.test(source.slice(t.end)));
  if (!tokens.length) return festival.test(source) ? {} : undefined;
  // 明确写出的无效日期、已过的节日周内日必须重选，不接受模型自行顺延。
  if (tokens.some(t => (!t.options.length && !t.week) ||
      (holiday.test(t.text) && t.text.includes('周') && t.options.every(d => d < today)))) return { part: true, ok: () => false };
  if (tokens.some(t => !t.options.length)) return {};
  for (let i = 1; i < tokens.length; i++) {
    const pair = [tokens[i - 1], tokens[i]];
    if (pair[0].week === pair[1].week || !/^[\s,()是即]{0,3}$/.test(source.slice(pair[0].end, pair[1].index))) continue;
    // 相邻的“周六 27 号”说的是同一天。没说“下周”的星期只核对是周几，“1月2号（周六）”不必是最近的周六。
    const [week, exact] = pair[0].week ? pair : pair.toReversed();
    const agree = week.options.some(w => exact.options.some(d => /^[本这下]/.test(week.text) ? w === d : dayOfWeek(w) === dayOfWeek(d)));
    if (!agree) return { options: unique([...exact.options, ...week.options]).sort(), pick: true };
    tokens.splice(tokens.indexOf(week), 1);
    i--;
  }
  const specific = tokens.filter(t => !t.text.endsWith('末'));
  return { options: unique((specific.length ? specific : tokens).flatMap(t => t.options)), pick: !specific.length };
}

const unit = '(?::\\d{2}|点(?:钟|整|半)?|时(?!段|间))';
const span = `(?<![\\d.:/-])(${period})?\\s*(${hour})\\s*(${unit})?\\s*(?:[-–—~到至]|打到)\\s*(${period})?\\s*(${hour})(?!\\d)` +
  `\\s*(?:(${unit})|(?!\\s*(?:[块片个元人天月日号折次秒分%]|场(?!地))))`;
const moment = `(${period})?\\s*(${hour})\\s*(${unit})`;

/** 否定的是时间范围本身时，不把它当作改期。场号排除与只查不订仍可另行处理。 */
export function rejectsClockRange(message: string, candidates?: Window[]): boolean {
  const source = message.replace(/\s/g, '').replace(new RegExp(day, 'g'), '');
  for (const range of source.matchAll(new RegExp(span, 'g'))) {
    if (candidates && !hoursOf(numberOf(range[2]), numberOf(range[5]), range[1], range[4])
      .some(w => candidates.some(c => c.join() === w.join()))) continue;
    const before = source.slice(0, range.index);
    const after = source.slice(range.index + range[0].length);
    if (/(?:取消|撤销|去掉|排除|不要?|别|不想)(?:再|改到|改成|换成|选|打|订|预约)*$/.test(before) ||
        /^(?:这[个段]|时段|的场地?|都|先)*(?:取消|撤销|去掉|排除|不要|不打|不订|别订)(?:了|吧)?(?:$|[,。;!])/.test(after)) return true;
  }
  return false;
}

/** 计划助手单独核对原话里的范围数。readHours 会合并备选，不能据合并后的长度判定早晚歧义。 */
export function singleClockRange(message: string): boolean {
  if (new RegExp(dayPart).test(message) || (message.match(new RegExp(day, 'g'))?.length ?? 0) > 1) return false;
  const source = message.replace(new RegExp(day, 'g'), ' ');
  const ranges = [...source.matchAll(new RegExp(span, 'g'))];
  if (ranges.length !== 1) return false;
  const [range] = ranges;
  if (range[1] || range[4] || numberOf(range[2]) > 12 || numberOf(range[5]) > 12) return false;
  const rest = source.slice(0, range.index) + ' ' + source.slice(range.index + range[0].length);
  return !new RegExp(moment).test(rest) && !/半|分钟|小时|钟头|:\d/.test(rest);
}

const multiAlternative = /或|还是|选一|挑一|择一|其中|任[选一意]|都[行可]|均可|哪[天个]|同一天|没空|不行|不是|举例|比如|假设|如果我说/;

function pairedTerms(text: string, pattern: string): boolean {
  const parts = [...text.matchAll(new RegExp(pattern, 'g'))];
  return parts.some((part, i) => {
    const next = parts[i + 1];
    if (!next || part[0].trim() === next[0].trim()) return false;
    const join = text.slice(part.index + part[0].length, next.index).trim();
    const after = text.slice(next.index + next[0].length).trimStart();
    return /^(?:和|与|及|、|还有|以及)$/.test(join) ||
      (!join && /^(?:[两2]天(?!后)|都要|各订|分别)/.test(after));
  });
}

/** 只拦截明确并列的多个日期。二选一、改口或举例不代表同时订多天，也不影响同日备选多时段。 */
export function multipleDays(message: string): boolean {
  const text = plain(message);
  return !correcting.test(text) && !multiAlternative.test(text) && pairedTerms(text, day);
}

/** 只拦截明确并列的日期或时段。一个日期有多种解释、备选或改口都不代表要订多次。 */
export function multipleSlots(message: string): boolean {
  const text = plain(message);
  return !correcting.test(text) && !multiAlternative.test(text) && (pairedTerms(text, day) || pairedTerms(text, span));
}

export function numberOf(text: string): number {
  if (/\d/.test(text)) return Number(text);
  const digit = (c: string) => c === '两' ? 2 : '零一二三四五六七八九'.indexOf(c);
  const [tens, ones] = text.includes('十') ? text.split('十') : ['0', text];
  return (tens === '0' ? 0 : tens ? digit(tens) : 1) * 10 + (ones ? digit(ones) : 0);
}

const asWindow = ([start, end]: number[]): Window => [`${start}:00`.padStart(5, '0'), `${end}:00`.padStart(5, '0')];
const startOf = ([start]: Window) => Number(start.slice(0, 2));
/** 12 点及以前的钟点可能指上午或下午。 */
const either = (h: number) => h <= 12 ? [h, h + 12] : [h];

/** 列出钟点可能的意思，取最短的几种。“2点到4点”只能是下午，“8点到10点”则上午和晚上都有可能。 */
function hoursOf(start: number, end: number, from = '', to = '', literal = false): Window[] {
  const [starts, ends] = literal ? [[start], [end]] : [either(start), either(end)];
  const all = starts.flatMap(a => ends.map(b => [a, b])).filter(([a, b]) =>
    a >= 8 && a < b && b < 24 && (!from || inPart(from, a)) && (!to || inPart(to, b - 1)));
  const shortest = Math.min(...all.map(([a, b]) => b - a));
  return all.filter(([a, b]) => b - a === shortest).map(asWindow);
}

type Hours = {
  window?: Said<Window>;
  /** 单独说的上午、晚上等，以及明确不要的。只用来在几种可能里选，或等用户补钟点。 */
  parts: string[];
  not: string[];
  start?: number[];
  duration?: number;
};

function readHours(source: string): Hours {
  const out: Hours = { parts: [], not: [] };
  const blank = (found: string) => ' '.repeat(found.length);
  let rest = source.replace(new RegExp(day, 'g'), blank);
  const spans: { options: Window[]; text: string }[] = [];
  let half = false;
  // “明晚 8-10”“下午场 2-4”里的早晚紧挨着钟点，算钟点的一部分。
  const near = (index: number) => source.slice(0, index).match(new RegExp(`${dayPart}(?=[场的]?[\\s,]?$)`))?.[0];
  rest = rest.replace(new RegExp(span, 'g'), (found: string, p1: string, h1: string, u1: string, p2: string, h2: string, u2: string, index: number) => {
    // 日期换成等长的空格后，匹配可能从日期开头开始。以钟点在原句的位置判断“明晚”等修饰语。
    index += found.length - found.trimStart().length;
    if (!/\d/.test(h1 + h2) && !p1 && !u1 && !u2 && !near(index)) return found;
    const before = source.slice(0, index);
    if (refusing.test(before) || /(?:原本|本来|原来|上次)[^,。;]*$/.test(before) || new RegExp(`^\\s?${refused}`).test(source.slice(index + found.trimStart().length))) return blank(found);
    half ||= /半|:(?!00)/.test((u1 ?? '') + (u2 ?? ''));
    const part = p1 ?? near(index);
    const [a, b] = [numberOf(h1), numberOf(h2)];
    const read = (from?: string, to?: string) => hoursOf(a, b, from, to, /^:/.test(u1 ?? '') && /^:/.test(u2 ?? '') && !from && !p2);
    // 早晚和钟点对不上时，保留钟点本身的意思供用户确认。
    const fitting = read(part, p2);
    spans.push({ options: fitting.length ? fitting : read(), text: found });
    if (!fitting.length) out.window = { options: read(), pick: true, label: part ?? p2 };
    return blank(found);
  });
  const moments = [...rest.matchAll(new RegExp(moment, 'g'))].map(m => ({ hours: either(numberOf(m[2])).filter(h => {
    const part = m[1] ?? near(m.index);
    return h < 24 && (part ? inPart(part, h) : h >= 8);
  }), half: /半|:(?!00)/.test(m[3]), text: m[0].trim() }));
  rest = rest.replace(new RegExp(moment, 'g'), blank);
  for (const m of source.matchAll(new RegExp(dayPart + '(?!好)', 'g'))) {
    if (!rest.slice(m.index, m.index + m[0].length).trim() && !/^[今明后].$/.test(source.slice(m.index - 1, m.index + 1))) continue;
    const no = refusing.test(source.slice(0, m.index)) || new RegExp(`^[^,。;\\d]{0,4}${refused}`).test(source.slice(m.index + m[0].length));
    (no ? out.not : out.parts).push(m[0]);
  }
  const length = rest.match(/(?<!(?:[盯捡蹲]|提前|截止)[^,。;]{0,4})(?<!\d)([一二两三四五六俩]|\d)\s?个?(?:小时|钟头)/);
  if (length) out.duration = length[1] === '俩' ? 2 : numberOf(length[1]);

  if (half || (!spans.length && moments.length === 1 && moments[0].half)) return { ...out, window: { ok: () => false, label: '整点' } };
  if (out.window) return out;
  if (spans.length === 1) {
    const { options } = spans[0];
    const [first] = options;
    const hours = first && Number(first[1].slice(0, 2)) - startOf(first);
    if (/之间|以内|之内|范围|里面?[挑选任]|任意/.test(rest) || (out.duration && first && out.duration !== hours)) {
      // “14 点到 18 点之间打两小时”给的是范围。
      return { ...out, window: { label: `${spans[0].text.trim()}之间`, ok: ([a, b]) => options.some(([x, y]) => a >= x && b <= y) &&
        (!out.duration || Number(b.slice(0, 2)) - Number(a.slice(0, 2)) === out.duration) } };
    }
  }
  if (spans.length) return { ...out, window: { options: spans.flatMap(s => s.options) } };
  if (moments.length === 1) out.start = moments[0].hours;
  else if (moments.length > 1) {
    // “八点开始，十点结束”读不出确切时段，但开始和结束都要是说过的钟点。
    const said = moments.flatMap(m => m.hours);
    out.window = { label: moments.map(m => m.text).join('、'), ok: ([a, b]) => said.includes(Number(a.slice(0, 2))) && said.includes(Number(b.slice(0, 2))) };
  }
  return out;
}

/** 按“优先、放最后”等说法调整先后。说了倒序这类读不出的顺序时返回 undefined。 */
function arrange(text: string, list: string[]): string[] | undefined {
  if (/倒序|反过来|反着/.test(text)) return list.toReversed();
  if (/从大|从小|[升降]序|编号/.test(text)) {
    if (new Set(list.map(c => c[0])).size !== 1) return undefined;
    const sign = /从大|降序/.test(text) ? -1 : 1;
    return list.toSorted((a, b) => sign * (Number(a.slice(1)) - Number(b.slice(1))));
  }
  const grab = (...patterns: string[]) => patterns.map(p => codes(text.match(new RegExp(p, 'i'))?.[1] ?? '')).find(c => c.length) ?? [];
  const run = courtList.replaceAll(',', '');
  const head = grab(`(?:优先(?:顺序)?|首选|第一选择|先)[选订用试看排要考虑是:]*\\s?(${run})`,
    `(${run})\\s?(?:最?优先|首选|[放排]?[在到]?(?:最前|前面|第一|前))`);
  const tail = grab(`(?:最后|备选|候补)[^,。;]{0,3}?(${run})`, `(${run})\\s?(?:[放排]?[在到]?(?:最后|后面|末尾|备选|候补))`);
  const middle = list.filter(c => !head.includes(c) && !tail.includes(c));
  return unique([...head, ...middle, ...tail]);
}

/** 读出一条消息点名的场地。before 是之前说过的场地，补充、去掉和调序都在它上面改。 */
export function readList(found: ReturnType<typeof readCourts>, before: string[] | undefined, edited: string[] | undefined): Said<string[]> | undefined {
  const { text, typed, zones, excluded, doubtful } = found;
  const sure = (list: string[]) => !list.some(c => doubtful.includes(c) || doubtful.includes(c[0] + '区'));
  const moving = before && typed.length > 0 && typed.length < before.length && typed.every(c => before.includes(c)) && /优先|先|第一|前|后/.test(text);
  if (edited && !doubtful.length && !moving) return { options: [edited] };
  const label = [...zones.map(z => z + ' 区'), ...typed].join('、');
  const loose = text.split(/[,。;!?\n]/).filter(c => !/时间|时段|日期|几点|价|钱|块数/.test(c)).join();
  const anything = /(?:其他|其它|别的|剩下|全部|所有|哪里)[^,不别]{0,6}(?:行|可以|随|都)(?![^,]*[不别])/.test(loose);
  if (!typed.length && !zones.length) {
    // 只有含义不明的场号时，不能把名单以外的场地当作允许范围。
    if (doubtful.length) return { part: true, ok: () => false };
    if (before && /倒序|反过来|反着/.test(loose)) return { options: [before.toReversed()] };
    if (before && /优先|[换调改][^,]{0,4}顺序/.test(loose))
      return { label: before.join('、'), ok: list => sure(list) && list.toSorted().join() === before.toSorted().join() };
    return anything || /随便|任意|任选|随意|不挑|哪[块片]|所有|全部|你[定选看]|看着|推荐|VIP|\d\s?号场|场号/i.test(loose) ? {} : undefined;
  }
  const ranked = /优先|先|首选/.test(text);
  const rank = (c: string) => zones.includes(c[0]) ? zones.indexOf(c[0]) : zones.length;
  if (anything || (zones.length && !typed.every(c => zones.includes(c[0])) && !ranked) || !typed.length) {
    // “优先 B 区”时其他区也可以排在后面，“先 B 区后 A 区”和“只要 B 区”则不行。
    const open = anything || (ranked && zones.length < 2 && !/[只仅]/.test(text));
    return { label, ok: list => sure(list) && typed.every(c => list.includes(c)) && (open || list.every(c => typed.includes(c) || zones.includes(c[0]))) &&
      (!ranked || (!zones.length || zones.includes(list[0][0])) && list.every((c, i) => !i || rank(list[i - 1]) <= rank(c))) };
  }
  const adding = before && (/加|也要|还要|补|备选|候补/.test(text) || (excluded.length > 0 && /换/.test(text)));
  const list = arrange(text, unique([...(adding || moving ? before : []), ...typed]));
  if (!list || !sure(typed)) return { label, ok: value => sure(value) && value.length === (adding || moving ? before.length : typed.length) && value.every(c => typed.includes(c) || before?.includes(c)) };
  return { options: [ranked && zones.length ? list.toSorted((a, b) => rank(a) - rank(b)) : list] };
}

/** 读出一条消息里的块数。被否定的、说单价的不算，“各一块”按场地数算。 */
export function readCount(change: ReturnType<typeof readChange>, courts: string[] | undefined, before: number | undefined): Said<number> | undefined {
  if (change.reference) return { options: [change.values.courtsNeeded!] };
  const all = courts ? { options: [courts.length] } : {};
  const text = change.counting.replace(/不要?拆[场开分]*|不用拆|(?:不要?|别)换场|分别/g, ' ');
  const number = '([一二两三四1-4])';
  const toCount = (n: string) => count[n] ?? Number(n);
  const block = `${number}\\s?(?:[块片](?!钱)|个?场(?![次馆球]))`;
  const demand = new RegExp(`[订约要需来选找]\\s?${block}`);
  // 已说要几块时，“各自打满两小时”不等于每个候选各订一块。
  const each = text.includes('各自') && (!demand.test(text) || new RegExp(`各自[^,。;!?\\n]*${block}`).test(text));
  if (each || /各(?!自)|一边|都要(?!在?同一[块片])|全要|都订|全订/.test(text)) return all;
  const choice = text.match(/[一二两三四1-4]选([一二两三四1-4])/);
  if (choice) return { options: [toCount(choice[1])] };
  const [, spoken] = text.match(new RegExp(`数量\\s?[:为是]?\\s?${number}(?!\\d)`)) ?? [];
  if (spoken) return { options: [toCount(spoken)] };
  const unread = /(?<!第)[\d一二两三四五六七八九几多单双俩]\s?(?:[块片](?!钱)|个?场(?![次馆球]))|俩|两个(?!人|小时|钟)|场地?要/;
  // “就这三块”单独限定候选时，数字须与本轮点名的场地吻合。“就要这三块”仍是需求。
  const listed = courts?.length && courts.every(c => change.typed.includes(c));
  let clauses = text.split(/[,。;!?\n]/);
  if (listed && (demand.test(text) || /先看|再看|候选/.test(text)) && !correcting.test(text)) {
    clauses = clauses.filter(c => {
      const size = c.trim().match(/^就这\s?([一二两三四1-4])\s?[块片](?:场地?)?(?:候选)?$/)?.[1];
      return !size || toCount(size) !== courts.length;
    });
  }
  // “订一块要多少钱”里的“少”不是缺口。单问“一块多少钱”仍按单价处理。
  let said = clauses.map(c => demand.test(c) ? c.replace(/多少钱/g, ' ') : c)
    .filter(c => !/不|别|没|少|剩|至少|起码/.test(c)).join();
  const requested = said.match(demand)?.[1];
  if (requested && toCount(requested) === 1) said = said.replace(/同一\s?[块片](?!钱)/g, ' ');
  const pair = said.match(new RegExp(`${number}\\s?(?:[-–~到至或、]|或者|还是)\\s?${block}`));
  const found = pair ? pair.slice(1).map(toCount) : [...said.matchAll(new RegExp(`(?<![\\d.第])${block}`, 'g'))].map(m => toCount(m[1]));
  const priced = change.prices.blocks.filter(n => n > 1);
  // “希望一块原价不超过 230”是单价。
  const totals = unique([...found, ...priced]).filter((n, _i, list) => n !== 1 || list.length < 2 || !new RegExp(`${unitPrice.source}|[一1]\\s?[块片]\\s?(?:不超|别超|最[多高])`).test(change.text));
  if (/(?:再|加|多)[要订来]?\s?[一二两三四1-4]\s?[块片个]/.test(said)) return before && totals.length === 1 ? { options: [before + totals[0]] } : {};
  if (totals.length > 1) return { options: totals, pick: !correcting.test(said) };
  // “B7 一块，B4 一块”是分开说的，不能只算一块。
  if (totals.length && (totals[0] > 1 || found.length < 2 || !courts || courts.length < 2)) return { options: totals };
  return totals.length || clauses.some(c => unread.test(c)) ? {} : undefined;
}

const actionWords = [
  ['watch', /捡漏|盯|蹲/g], ['release', /定时|开抢|准点抢?/g], ['book', /预订|预约|下单|订(?!单)|(?<!大)约(?!定|束)/g],
] as const;
/** 去掉这些内容后什么也不剩，才算肯定的操作要求。提问、引用、否定、讲规则都会剩下字。 */
const plainRequest = new RegExp(`${day}|${dayPart}|[ABV]\\s?\\d+|[ABV]\\s?区|小时|场地|任务|方案|一下|直接|立即|谢谢|麻烦|继续|还是|然后|改成|换成|开始|吧` +
  '|[请帮给我们就先想要再挂抢设做来开个的了啊呀哦把去在按从到至打点钟半时分秒每隔次查早提前周号日月块片场和与、\\d一二两三四五六七八九十\\s:.()/~–-]', 'g');

function readActions(task: string): Omit<Request['actions'], 'asked'> | undefined {
  const wanted = new Set<BookingAction>();
  const denied = new Set<BookingAction>();
  const discussing = /规则|要求|请问|想问|我问|询问|[?？]|什么|如何|怎么|比如|例如|意思|解释|转述|引用|取消|[“”‘’「」"']/.test(task);
  let unsure = discussing || /算了|再说|先不|不用了/.test(task);
  for (const clause of task.split(/[,。;!\n]/)) {
    const kinds = actionWords.filter(([, words]) => clause.search(words) >= 0);
    if (!kinds.length) { unsure ||= /[挂刷抢]/.test(clause); continue; }
    const rest = kinds.reduce((text, [, words]) => text.replace(words, ''), clause).replace(plainRequest, '');
    for (const [kind, words] of kinds) {
      if (/不[够足]|[订约抢]不到/.test(clause) && /就|则|再/.test(clause)) unsure = true;
      else if (new RegExp(`(?:不|别|甭|勿)[^,]{0,5}(?:${words.source})`).test(clause)) denied.add(kind);
      else if (!rest) wanted.add(kind);
      else unsure = true;
    }
  }
  // “我想问，捡漏”这样的提问跨了标点，不能只看动作所在的分句。
  if (discussing) wanted.clear();
  const previewing = discussing || /试算|[查看]|余场|多少钱|还有吗/.test(task);
  return wanted.size || denied.size || unsure || previewing ? { wanted, denied, unsure, previewing } : undefined;
}

const hints: { [F in Item]: RegExp } = {
  date: /\d\s?[月日号]|周|星期|礼拜|元旦|五一|国庆|春节|除夕|初[一二三四五六七]|元宵|清明|端午|七夕|中秋|重阳|[前后隔]一?天|哪天|日期|\d{1,2}[./]\d{1,2}/,
  window: /\d\s?[点时]|\d:\d|[ap]m|整天|全天|(?<![前后])一天|时段|时间|推迟|顺延|延后|提早|[早晚]一?点/i,
  courts: /场地|场号|号场|VIP|[ABV]\s?区/i,
  courtsNeeded: /块数|几块|几个场|选[一二两三]/,
  maxPrice: /元(?!旦)|块钱|价|钱|预算|上限|限额|以内|以下|不超|别超|[¥￥]|(?<!\d)\d{3}(?!\d)|百|便宜|贵|封顶|最多|控制/,
};

/**
 * 按先后合并整段对话中用户自己的话，同一项以后说的为准。只读场次和条件，不含授权和扣卡上限。
 * selected 是上次试算选中的场地，只用来理解“刚才那两块”。
 */
export function readRequest(messages: { role: string; content: string }[], config: AgentConfig, now: number, selected?: string[]): Request {
  const today = formatMs(now, config.release.tzOffset).slice(0, 10);
  const year = Number(today.slice(0, 4));
  const request: Request = {
    said: {}, excluded: new Set(), named: new Set(), cardAmounts: [], priceAsked: messages.some(m => m.content === priceQuestion), confirmed: {},
    actions: { wanted: new Set(), denied: new Set(), unsure: false, previewing: false, asked: messages.some(m => m.content === questions.action) },
  };
  const { said, confirmed } = request;
  const only = <F extends Item>(item: F) => said[item]?.options?.length === 1 ? said[item]!.options![0] as Values[F] : undefined;
  const missed: { [F in Item]?: number } = {};
  let hours: Window[] = [];
  let start: number[] | undefined;
  let cardSeen = false;

  messages.forEach(({ role, content }, i) => {
    if (role !== 'user') return;
    if (startsOver(content)) {
      for (const item of items) delete said[item];
      request.excluded.clear();
      request.named.clear();
      hours = [];
      start = undefined;
    }
    const question = messages[i - 1]?.content ?? '';
    const confirming = items.find(f => question.startsWith(names[f] + '请确认：'));
    const asked = confirming ?? required.find(f => question === questions[f]) ?? (/^原价上限/.test(question) ? 'maxPrice' : undefined);
    // 只回了一个数时，按刚问的那一项理解。
    const bare = plain(content).match(/^(\d+(?:\.\d+)?|[一二两三四])\s?[个块元]?[吧。]?$/)?.[1];
    const message = !bare ? content : asked === 'courtsNeeded' ? bare + '块' : asked === 'date' ? bare + '号' : asked === 'maxPrice' ? '原价上限 ' + bare : content;
    const old = { courts: only('courts'), courtsNeeded: only('courtsNeeded'), maxPrice: only('maxPrice'), selected };
    const change = readChange(message, old, cardSeen, question === questions.cardPrice);
    const { text, prices } = change;
    const set = <F extends Item>(item: F, value: Said<Values[F]> | undefined) => {
      if (!value) return;
      Object.assign(said, { [item]: value });
      // 主动改口后，这一项可以再确认一次。
      if (item !== confirming) delete confirmed[item];
    };
    const before = { ...said };

    // 归一日期写法。“1-2 14-16 点”里的 1-2 是日期，单独一个 1-2 按刚问的那一项理解。
    let slots = change.slots
      .replace(/(\d{4})\s?[/.年]\s?(\d{1,2})\s?[/.月]\s?(\d{1,2})(?!\d)\s?日?/g, '$1-$2-$3')
      .replace(/([今明后])儿/g, '$1天')
      .replace(/明年\s?(\d{1,2})\s?月\s?(\d{1,2})\s?[日号]?/g, `${year + 1}-$1-$2`)
      // 跨年后的首个星期从元旦（含当天）算起，不能直接取离今天最近的星期。
      .replace(/(?:跨完年|跨年后)(?:碰上|遇到)?的?(?:头一|第一|首)个((?:周|星期|礼拜)[一二三四五六日天])/g, (_, weekday: string) => {
        const first = datesOf(weekday, `${year}-01-01`)[0];
        return first >= today ? first : datesOf(weekday, `${year + 1}-01-01`)[0];
      })
      .replace(/(?<![\d.])(1[0-2]|0?[1-9])\.(3[01]|[12]\d|0?[1-9])(?![\d.]|\s?(?:元|块|折|%|小时|个|倍))/g, '$1月$2日')
      // 开售、截止和“周五前告诉我”里的时间不是打球时间，已认出的开抢和截止时刻由 readChange() 取走。
      .replace(new RegExp(`${day}\\s?${dayPart}?\\s?(?:${clock})?\\s?(?:准点|定时)?\\s?(?:开抢|开售|放场|截止|停止|之?前(?!面|一))`, 'g'), ' ')
      .replace(/上+个?(?:周|星期|礼拜)[一二三四五六日天末]?|(?<!\d)(?:10|[1-9])\s?号(?=场|馆)/g, ' ');
    const pair = /(?<![\d:.–-])(1[0-2]|0?[1-9])-(3[01]|[12]\d|0?[1-9])(?![\d:-]|\s?[点时:块片天])/g;
    const others = slots.replace(pair, ' ');
    const timed = new RegExp(span).test(others) && !new RegExp(day).test(others);
    slots = slots.replace(pair, (found, m: string, d: string) => {
      const [date] = datesOf(`${m}/${d}`, today);
      return date && date <= addDays(today, 60) && (Number(d) > 23 || timed || asked === 'date') ? `${m}月${d}日 ` : found;
    });
    // 回答开抢、截止时刻时给的时间不是打球时间。
    if ((question === questions.release || question === questions.watch) && !/改|换/.test(text)) slots = '';

    set('date', readDate(slots, today) ?? (/日期|换.{0,2}天/.test(slots) ? {} : undefined));
    const when = readHours(slots);
    start = when.start ?? start;
    const fitting = (options: Window[]) => {
      const allowed = options.filter(w => !when.not.some(p => inPart(p, startOf(w))));
      const wanted = allowed.filter(w => when.parts.some(p => inPart(p, startOf(w))));
      return wanted.length ? wanted : allowed;
    };
    const ending = when.duration && !when.window ? start?.map(h => asWindow([h, h + when.duration!])) : undefined;
    const spoken = when.window?.options ?? ending;
    if (spoken) {
      hours = unique(spoken.map(w => w.join())).map(w => w.split(',') as Window);
      const options = when.window?.pick ? hours : fitting(hours);
      // 一个钟点有两种读法时要问清。另外说了几个时段时，只核对草稿是否在其中。
      const vague = options.length > 1 && new Set(options.map(w => startOf(w) % 12)).size === 1;
      set('window', options.length ? { options, pick: when.window?.pick || vague, label: when.window?.label } : { ok: () => false, label: '有效的整点时段' });
    } else if (when.window) set('window', when.window);
    else if (when.start) set('window', { ok: w => when.start!.includes(startOf(w)), part: true });
    else if (when.parts.length || when.not.length) {
      if (/同样|相同|一样/.test(slots) && hours.length === 1) {
        const [a, b] = hours[0].map(t => Number(t.slice(0, 2)));
        hours = hoursOf(a % 12, b % 12);
      }
      const options = fitting(hours);
      const ok = (w: Window) => !when.not.some(p => inPart(p, startOf(w))) && (!when.parts.length || when.parts.some(p => inPart(p, startOf(w))));
      if (options.some(ok)) set('window', { options, pick: options.length > 1 });
      else if (when.parts.length) set('window', { ok, part: true });
    }
    // 日期和时段都说了几种时，分不清怎么搭配。
    if ((said.date?.options?.length ?? 0) > 1 && (said.window?.options?.length ?? 0) > 1 && !correcting.test(text)) {
      said.date = { ...said.date, pick: true };
      said.window = { ...said.window, pick: true };
    }

    const found = readCourts(text);
    for (const c of [...found.typed, ...found.zones.map(z => z + '区')]) request.excluded.delete(c);
    for (const c of found.typed) request.named.add(c);
    for (const c of found.excluded) {
      request.excluded.add(c);
      for (const n of request.named) if (n === c || n[0] + '区' === c) request.named.delete(n);
    }
    set('courts', readList(found, old.courts, change.values.courts));
    set('courtsNeeded', readCount(change, only('courts'), old.courtsNeeded));

    // 只有明确说“合计每小时”且时段唯一时，才能核对整单总额。每块限价不能这样换算。
    const window = only('window');
    const caps = unique(prices.original);
    if (!caps.length && prices.hourlyTotal !== undefined && window)
      caps.push(prices.hourlyTotal * (Number(window[1].slice(0, 2)) - startOf(window)) / 100);
    if (prices.unclear) request.said.maxPrice = { options: [], pick: true };
    else if (question === priceQuestion && !prices.mentioned && /卡/.test(text)) delete said.maxPrice;
    else if (prices.mentioned) {
      const unsure = !prices.removed && /算了|不对|说错|打错|才对/.test(text) && !/\d\s?(?:元)?才对/.test(text);
      const informal = !caps.length && /[一二两三四五六七八九]百[一二两三四五六七八九](?!十)/.test(text);
      if (informal) set('maxPrice', { label: '请用数字写明整单原价上限', ok: () => false });
      else set('maxPrice', unsure || !(caps.length || prices.removed) ? {} : { options: caps.length ? caps : [undefined], pick: caps.length > 1 });
    } else if (hints.maxPrice.test(prices.rest) && (!said.maxPrice || /\d{3}/.test(prices.rest))) set('maxPrice', {});
    request.cardAmounts.push(...prices.cardAmounts);
    cardSeen ||= prices.cardAmounts.length > 0;

    const actions = readActions(change.task);
    if (actions) Object.assign(request.actions, actions);

    // 答非所问时再问一次，“你定”或连答两次都读不出时不再问，采用模型的理解并请用户核对。
    if (asked && said[asked] === before[asked]) {
      missed[asked] = (missed[asked] ?? 0) + 1;
      const understood = items.some(f => said[f] !== before[f]) || change.actions.size > 0;
      if ((!said[asked] || said[asked]!.part) && (!understood || missed[asked]! > 1)) Object.assign(said, { [asked]: {} });
    }
    if (confirming) confirmed[confirming] = { text: question, answered: said[confirming] !== before[confirming] };
    for (const f of ['date', 'window', 'courts', 'courtsNeeded'] as const) if (!said[f] && hints[f].test(f === 'courts' || f === 'courtsNeeded' ? text : slots)) Object.assign(said, { [f]: {} });
  });
  return request;
}

/**
 * 核对第一份草稿。只去掉用户明确排除的场地和用户没提过的原价上限，其余不一致时追问，由 ask 返回。
 * 同一项确认过一次后不再问：回答是所给的说法之一时照办，否则采用模型的理解，由 unsure 返回，请用户核对。
 * 用户和习惯都没给的必要条件算模型自行填写，由 assumed 返回，调用方决定追问还是标明。
 */
export function checkFirst(request: Request, draft: DraftInput, defaults: Preferences = {}) {
  const next: DraftInput = { ...draft };
  const assumed: Item[] = [];
  const unsure: Item[] = [];
  const done = (ask?: string) => ({ ask, next, assumed, unsure });
  const { said, confirmed, cardAmounts } = request;
  const allowed = (list: string[]) => list.filter(c => !request.excluded.has(c) && (request.named.has(c) || !request.excluded.has(c[0] + '区')));
  const price = said.maxPrice;
  // 卡价被填成原价时先问清楚。问过一次后仍填错，就按用户的话去掉。
  const cardAsCap = draft.maxPrice !== undefined && cardAmounts.includes(draft.maxPrice) && !price?.options?.includes(draft.maxPrice);
  if (!request.priceAsked && (cardAsCap || (price?.pick && !price.options?.length))) return done(priceQuestion);
  if (cardAsCap && price?.options?.length === 1) next.maxPrice = price.options[0];
  else if (!price || cardAsCap) next.maxPrice = undefined;
  next.courts = allowed(draft.courts);
  if (!next.courts.length) return done(questions.courts);

  const settle = <F extends Item>(item: F, habit?: Values[F]): string | undefined => {
    const value = next[item] as Values[F];
    let saying = said[item] as Said<Values[F]> | undefined;
    if (item !== 'maxPrice' && (!saying || saying.part)) {
      if (habit === undefined || saying?.ok?.(habit) === false) {
        assumed.push(item);
        return saying?.ok?.(value) === false ? questions[item as keyof typeof questions] : undefined;
      }
      saying = { options: [habit] };
    }
    if (!saying) return undefined;
    const drop = (list: Values[F]) => (item === 'courts' ? allowed(list as string[]) : list) as Values[F];
    const options = saying.options?.map(drop);
    const matched = options ? options.some(o => String(o) === String(value)) : saying.ok?.(value) ?? true;
    if (matched && !saying.pick) {
      if (options?.length !== 1 && !(item === 'courts' && saying.ok)) unsure.push(item);
      return undefined;
    }
    const before = confirmed[item];
    if (!before && item === 'maxPrice' && saying.label) return '原价上限请确认：' + saying.label + '。';
    if (!before) return confirmation(item, [...(saying.label ? [saying.label] : []), ...(options?.map(show[item]) ?? []), show[item](value)]);
    if (before.answered && options?.length === 1 && (item === 'maxPrice' || offered(before.text, show[item](options[0])))) {
      Object.assign(next, { [item]: options[0] });
      return undefined;
    }
    if (item === 'courts' || item === 'courtsNeeded') {
      // 无法确认时不让模型补入范围外的场地或把多场降成单场。
      return item === 'courts' ? questions.courts : questions.courtsNeeded;
    }
    unsure.push(item);
    return undefined;
  };
  return done(settle('date') ?? settle('window', isWeekend(next.date) ? defaults.weekendWindow : defaults.weekdayWindow) ??
    settle('courts', defaults.courts) ?? settle('courtsNeeded', defaults.courtsNeeded) ?? settle('maxPrice'));
}

const listed = (fields: Item[]) => fields.map(f => names[f]).join('、');
export const assumedNote = (fields: Item[]) => fields.length ? `${listed(fields)}由助手暂填，你还没有说明，请核对` : '';
export const unsureNote = (fields: Item[]) => fields.length ? `${listed(fields)}没能自动核对，请对照你的原话确认` : '';
