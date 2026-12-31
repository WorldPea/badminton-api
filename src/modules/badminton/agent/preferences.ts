import fs from 'node:fs';
import { draftText } from './prompt.ts';

type Window = [string, string];

/** 本机管理员手写的非敏感默认条件。日期、金额、联系方式和任何授权都不在其中。 */
export type Preferences = {
  /** 按优先顺序排列的允许场地。 */
  courts?: string[];
  courtsNeeded?: number;
  /** 周一至周五的打球时段。 */
  weekdayWindow?: Window;
  /** 周六、周日的打球时段。 */
  weekendWindow?: Window;
};

const invalid = 'preferences.local.json 有误。仅支持 courts、courtsNeeded、weekdayWindow、weekendWindow，请对照 docs/preferences.md 修改。';

const valid: Record<keyof Preferences, (value: unknown) => boolean> = {
  courts: v => Array.isArray(v) && v.length > 0 && new Set(v).size === v.length &&
    v.every(c => typeof c === 'string' && /^(A([1-9]|10)|B[1-7]|V[1-3])$/.test(c)),
  courtsNeeded: v => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 4,
  weekdayWindow: isWindow,
  weekendWindow: isWindow,
};

function isWindow(value: unknown) {
  return Array.isArray(value) && value.length === 2 && value[0] < value[1] &&
    value.every(t => typeof t === 'string' && /^(0[89]|1\d|2[0-3]):00$/.test(t));
}

/** 文件不存在时返回 undefined。有任何错误或多余字段都整份拒绝，报错不带文件内容。 */
export function loadPreferences(file: string | URL = new URL('../../../../preferences.local.json', import.meta.url)): Preferences | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(invalid);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      !Object.entries(raw).every(([key, value]) => Object.hasOwn(valid, key) && valid[key as keyof Preferences](value)))
    throw new Error(invalid);
  const preferences = raw as Preferences;
  const { courts, courtsNeeded } = preferences;
  if (courts && courtsNeeded && courtsNeeded > courts.length) throw new Error(invalid);
  return preferences;
}

/** 判断本机是否已配置合法的常用订场习惯，不抛出异常也不回显内容。 */
export function hasValidPreferences(file?: string | URL): boolean {
  try {
    const loaded = loadPreferences(file);
    return Boolean(loaded && Object.keys(loaded).length > 0);
  } catch {
    return false;
  }
}

const phrase = /按照?(?:我(?:平时|常用)?的习惯|(?:平时|常用)的(?:订场)?习惯|平时那样|常用配置|(?:我的)?老规矩)/g;
const item = '[ABV]\\s?(?:\\d{1,2}(?!\\d)|区)';
const list = `${item}(?:[\\s、和与及/]{0,3}${item})*`;
const exclusions = [
  // “不要 B7 以外的”意思相反，“除了 B7 再加一块”不是排除，都不在这里识别。
  `(?<![要是能])(?:(?:不(?:要|想要?|是|考虑)?|别|避开)(?:[给帮替]我|安排|[再用选订要排])*|去掉|排除|拒绝)\\s?(${list})(?!\\s?要(?!\\s?[ABV]))(?![^。\\n]*(?<!另)外)`,
  `除了?\\s?(${list})\\s?(?:[以之]?外)?(?![^。\\n]*(?:还(?!是)|[再也另加]))`,
  `(${list})\\s?(?:场地?)?[就都也]?(?:不(?:要|想要?|选|订|考虑|能[用选订])|别(?:[选要订用]|考虑)|去掉|排除|除外|免)[掉了吧]*(?=[\\s,。;!]|$)`,
].map(source => new RegExp(source, 'gi'));

/** 全角转半角，连续空白只留一个。后面的匹配都依赖这一步，否则长空白会让正则反复回溯。 */
export const plain = (text: string) => text.normalize('NFKC').replace(/[^\S\n]+/g, ' ').replace(/ ?\n\s*/g, '\n').trim();

/** “一块卡价不超过 190”里的一块在说单价，不是要订的块数。 */
export const unitPrice = /(?:每|单|[一1])\s?[块片](?:场地?)?的?\s?(?:原价|卡价|价格|价钱)/g;

/** 取出能确定的场地排除项，text 是剩下的文字，排除项的位置换成 mark。 */
export function takeExclusions(message: string, mark = ' ') {
  const excluded: string[] = [];
  let text = plain(message);
  for (const pattern of exclusions) {
    text = text.replace(pattern, (_all, found: string) => {
      excluded.push(...found.match(new RegExp(item, 'gi'))!.map(c => c.replace(/\s/g, '').toUpperCase()));
      return mark;
    });
  }
  return { text, excluded };
}

/** 句中有否定，但不是在排除场地。 */
const harmless = /分别|特别|别的|有没有|没问题|差不多|不限|不够|不[到足超分变动]|(?:不要?|别)(?:拆|直接|急|[换降挂抢盯订]|下单|捡漏|定时|扣卡|付款|自动)|没(?:有|了)?(?=[^,]*(?:就|才|再|的话|也))|不行(?=就|的话|再|换)/g;
const denial = /[不别没勿免非未]|除|避|去掉|剔|删|讨厌|算了/;

/** 先列候选再排除时，否定只作用于“里不要”之后的场号。 */
export function separateCourtExclusions(text: string) {
  return text.replace(/([ABV]\s?\d{1,2})\s?[里中](?=\s?(?:不要|排除|去掉)\s?[ABV]\s?\d)/gi, '$1,');
}

/**
 * 读出一条消息点名的场地。排除的、分不清要不要的都单独列出，typed 和 zones 只含明确要的。
 * text 是只剩下明确要求的分句，供调用方判断先后。
 */
export function readCourts(message: string) {
  const only = `(${list})`;
  const { text, excluded } = takeExclusions(separateCourtExclusions(plain(message))
    // “A8 到 A10”按说的方向展开，“B3 以外的不要”就是只要 B3。
    .replace(/([ABV])\s?(10|[1-9])\s?[-–—~到至]\s?(?:([ABV])\s?)?(10|[1-9])(?!\d|\s?[点:月号日块片])/gi, (found, zone: string, a: string, other: string | undefined, b: string) => {
      if (other && other.toUpperCase() !== zone.toUpperCase()) return found;
      const [from, to] = [Number(a), Number(b)];
      return Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => zone + (from < to ? from + i : from - i)).join('、');
    })
    .replace(new RegExp(`(?:不要?|别)[选订用]?${only}\\s?[以之]?外[^,。;]*`, 'gi'), '只要$1')
    .replace(new RegExp(`${only}\\s?[以之]外[^,。;]*[不别][^,。;]*`, 'gi'), '只要$1')
    .replace(new RegExp(`除了?${only}[^,。;ABV]*(?:不(?:要|行|选|考虑)|别)[^,。;]*`, 'gi'), '只要$1'), '✂');
  const find = (source: string) => {
    const zones: string[] = [];
    const rest = source.replace(/[ABV](?:[\s、和与及/]{0,3}[ABV])*\s?区/gi, found => { zones.push(...found.toUpperCase().match(/[ABV]/g)!); return ' '; });
    return { zones, typed: (rest.match(/[ABV]\s?\d{1,2}(?!\d)/gi) ?? []).map(c => c.replace(/\s/g, '').toUpperCase()) };
  };
  const doubtful: string[] = [];
  const wanted: string[] = [];
  const bare: string[] = [];
  let cut = false;
  for (const clause of text.split(/[,。;!?\n]/)) {
    const { typed, zones } = find(clause);
    const named = [...typed, ...zones.map(z => z + '区')];
    const marked = clause.includes('✂');
    if (!named.length) { wanted.push(clause.replace(/✂/g, '')); cut = marked; continue; }
    const listed = new RegExp(`^\\s?${only}\\s?$`, 'i').test(clause);
    if (listed && cut) { bare.push(clause); continue; }
    cut = marked;
    if (!marked && !denial.test(clause.replace(harmless, ''))) { wanted.push(clause); continue; }
    // 同一句里有要有不要时，只认“要、换成”等词后面的场号。
    const kept = [...clause.matchAll(new RegExp(`(?<![不别])(?:[要按用选订就只]|换成|改成)\\s?${only}`, 'gi'))].map(m => m[1]).join('、');
    const { typed: sure, zones: sureZones } = find(kept);
    if (kept) wanted.push(kept);
    doubtful.push(...named.filter(c => !sure.includes(c) && !sureZones.includes(c[0]) ));
  }
  // “不要 A1，A2，要 B7”里的 A2 说不清。后面没有另外点名时，才当作要这几块。
  if (find(wanted.join()).typed.length || find(wanted.join()).zones.length) doubtful.push(...bare.flatMap(c => find(c).typed));
  else wanted.push(...bare);
  const kept = wanted.join();
  const { typed, zones } = find(kept);
  return { text: kept, excluded, doubtful, typed: [...new Set(typed)], zones: [...new Set(zones)] };
}

// 触发语前面只能是这些词。出现其他内容时可能是转述、假设或否定，不启用。
const lead = new RegExp([
  '请|麻烦|帮|给|我们?|那|就|还是|仍|都|直接|继续|[这本]次|想|需?要|预?订|预?约|抢|查|看|试算|捡漏|定时|一下|打球',
  '其[他它余]的?|剩下的?|大?[今明后][天晚早]|[这本下]+个?(?=周|星期|礼拜)|(?:周|星期|礼拜)[一二三四五六日天末]?|元旦',
  '上午|中午|下午|傍晚|白天|[早晚]上?|[场的把]|[\\s\\dABV:年月日号点半一二两三四五六七八九十块片区到至~/、-]',
].join('|'), 'gi');
const referred = /^\s*(?:预?订|预?约|抢|挂|下单|选)?\s*(?:[过了的是指吗呢么嘛会能行可怎对?])|^[^,。;!\n]*(?:[哪啥吗?]|会)/;

const quotes = /“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|《[^》]*》|"[^"]*"|'[^']*'|`[^`]*`/g;

/** 仅在当前消息明确要求按习惯办理时为真。否定、引用、提问等不确定的说法一律不算。 */
export function usesPreferences(message: string): boolean {
  const { text: unquoted } = takeExclusions(plain(message).replace(quotes, ' '));
  const text = unquoted.replace(/有没有|不[够足]|不超过|不要?拆场|别的/g, ' ');
  const found = [...text.matchAll(phrase)];
  return found.length > 0 &&
    !/[“”‘’「」『』《》"'`]/.test(text) &&
    !/[不别没勿甭非未否]|说|问|意思|什么|怎么|如何|解释|[例比]如|几点|算了|取消|作废|上次|昨/.test(text) &&
    !/习惯|规矩/.test(text.replace(phrase, ' ')) &&
    found.every(m => {
      // 前面的分句也要看，“转述一下，按老规矩订周六”不是在要求办理。
      const before = text.slice(0, m.index).replace(/[,。;!\n]/g, '');
      return !before.replace(lead, '') && !referred.test(text.slice(m.index + m[0].length));
    });
}

/** “之前说的都作废，我重新说”。之前的条件和习惯都不再沿用。 */
export const startsOver = (message: string) =>
  /重新(?:说|来|选|开始)|从头|忘[掉了]|(?:之前|刚才|刚刚|前面|所有|全部)[^,。;!\n]{0,8}(?:作废|取消|不算|不要)|(?:取消|作废|清空)[^,。;!\n]{0,3}(?:之前|刚才|刚刚|前面|所有|全部)/.test(plain(message));

/** “不按老规矩了”“别用默认设置”。停用只会多问几句，因此从宽判断，单纯提问除外。 */
export function dropsPreferences(message: string): boolean {
  const { text } = takeExclusions(plain(message).replace(/[“”‘’「」『』"'`]/g, ''));
  return startsOver(message) || (/习惯|规矩|默认|偏好/.test(text) && !usesPreferences(message) &&
    /[不别没勿甭]|算了|取消|作废|忽略|跳过|禁用|改|换/.test(text.replace(/是不是|要不要|能不能|可不可以|有没有|没问题|不[够足]|不超过/g, ' ')));
}

/**
 * 习惯仍适用时返回可参考的用户消息，否则返回 undefined。
 * 说过一次“按老规矩”后，补日期、回答追问时继续适用，直到方案生成或用户改口。只看对话文字，不另存状态。
 */
export function preferenceScope(messages: { role: string; content: string }[]): string[] | undefined {
  const start = messages.findLastIndex(m => m.role === 'assistant' && draftText.test(m.content)) + 1;
  const said = messages.slice(start).filter(m => m.role === 'user').map(m => m.content);
  const asked = said.findLastIndex(usesPreferences);
  return asked < 0 || said.slice(asked + 1).some(dropsPreferences) ? undefined : said;
}

const digit = '[一二两三四五六七八九十]';
const clock = `(?:\\d{1,2}|${digit}{1,3})\\s*(?::\\d{2}|[点时])`;
const hour = (time: string) => Number(time.slice(0, 2));
const periods: [RegExp, (start: number, end: number) => boolean][] = [
  [/早|上午/, (_start, end) => end <= 12],
  [/中午/, (start, end) => start >= 11 && end <= 14],
  [/下午/, (start, end) => start >= 12 && end <= 18],
  [/白天/, (_start, end) => end <= 18],
  [/晚/, start => start >= 18],
];

/** 用户给了钟点或说法含糊时不补时段。只说上午、晚上等，仅保留完全落在其中的时段，以最后一次说的为准。 */
function windowFilter(messages: string[]): (window?: Window) => Window | undefined {
  const texts = messages.map(withoutTaskTimes);
  if (texts.some(text => new RegExp(`${clock}|\\d\\s*[-–—~到至]\\s*\\d|时段|时间|小时|钟头|打到|傍晚|凌晨|[早晚]一?点|推迟|提早`).test(text))) return () => undefined;
  const named = texts.map(text => periods.filter(([pattern]) => pattern.test(text))).findLast(found => found.length) ?? [];
  return window => window && named.every(([, fits]) => fits(hour(window[0]), hour(window[1]))) ? window : undefined;
}

function withoutTaskTimes(message: string) {
  // 日期、开抢时刻和截止时刻里的数字不是打球时段。
  return message
    .replace(/\d{4}-\d{1,2}-\d{1,2}|(?<!\d)\d{1,2}[-/](?:2[5-9]|3[01])(?!\d)/g, ' ')
    .replace(new RegExp(`(?:早上?|上午|中午|下午|晚上?)?\\s*${clock}\\s*(?:开抢|开售|截止|停止)|(?:开抢|开售|截止|[盯捡]到|捡漏到)[^,。;]{0,8}?${clock}`, 'g'), ' ');
}

/** 从一条消息找出点名的场号、区域和说不清的场地要求。 */
function namedCourts(message: string) {
  const { text, typed, zones, excluded, doubtful } = readCourts(message);
  const others = text.replace(/[ABV](?:[\s、和与及/]{0,3}[ABV])*\s?区/gi, ' ');
  const unclear = doubtful.length > 0 || /[ABV]|优先|顺序|[反倒]过来|任意|随便|都[行可]|所有|全部|哪块|\d\s?号场/i.test(others) ||
    (zones.length > 0 && /还(?!是)|[也再加或先]/.test(others));
  return { typed, zones, excluded, unclear };
}

/**
 * 先保留用户明确指定的条件，场地排除和区域限制只能缩小原白名单。
 * 传入多条消息时按先后合并。场地要求以后说的为准，先前排除的场地在重新点名前一直排除。
 */
export function preferencePlan(said: string | string[], preferences: Preferences | undefined): {
  defaults?: Preferences; missing?: 'courts' | 'courtsNeeded';
} {
  const messages = [said].flat();
  if (!preferences || !messages.some(usesPreferences)) return {};
  const excluded = new Set<string>();
  let named = namedCourts('');
  for (const message of messages) {
    const now = namedCourts(message);
    if (now.unclear || now.zones.length) named = now;
    for (const c of [...now.typed, ...now.zones.map(z => z + '区')]) excluded.delete(c);
    for (const c of now.excluded) excluded.add(c);
  }

  const { typed, zones, unclear } = named;
  const allowed = unclear ? undefined : preferences.courts?.filter(c =>
    !excluded.has(c) && !excluded.has(c[0] + '区') && (!zones.length || zones.includes(c[0])));
  const courts = allowed?.length ? allowed : undefined;

  // 场号里的数字不是块数或钟点。
  const texts = messages.map(m => plain(m).replace(/[ABV]\s?\d{1,2}(?!\d)/gi, ' ').replace(unitPrice, ' '));
  const counting = new RegExp(`(?<![\\d周期拜])(?:\\d|${digit}|[几多单双俩])\\s*[块片个场]|块数`);
  const counted = texts.some(text => counting.test(text));
  const limit = courts?.length ?? (new Set(typed).size || Infinity);
  const { courtsNeeded } = preferences;
  const fit = windowFilter(texts);
  const resolved: Preferences = {
    courts,
    courtsNeeded: counted || (courtsNeeded ?? 0) > limit ? undefined : courtsNeeded,
    weekdayWindow: fit(preferences.weekdayWindow),
    weekendWindow: fit(preferences.weekendWindow),
  };
  const entries = Object.entries(resolved).filter(([, value]) => value !== undefined);
  // 排除后没有可选场地或不够常用块数时，必须追问，不能让模型补其他场地或降为单场。
  const missing = allowed?.length === 0 ? 'courts'
    : !counted && (courtsNeeded ?? 0) > limit ? 'courtsNeeded' : undefined;
  return { defaults: entries.length ? structuredClone(Object.fromEntries(entries)) : undefined, missing };
}

/** 只提取可补充的条件。生成方案时还需检查 preferencePlan 的 missing。 */
export function resolvePreferences(message: string, preferences: Preferences | undefined) {
  return preferencePlan(message, preferences).defaults;
}

/** 追加到系统提示的本轮补充信息，不改写用户消息。只拼接校验过的值。 */
export function preferenceNote({ courts, courtsNeeded, weekdayWindow, weekendWindow }: Preferences): string {
  const defaults = [
    courts && `允许的场地按优先顺序为 ${courts.join('、')}`,
    courtsNeeded && `同时需要 ${courtsNeeded} 块`,
    weekdayWindow && `打球日期为周一至周五时用 ${weekdayWindow.join('–')}`,
    weekendWindow && `打球日期为周六或周日时用 ${weekendWindow.join('–')}`,
  ].filter(Boolean).join('；');
  return `用户在对话中要求按习惯办理，可用的默认条件只有：${defaults}。
默认条件只补用户在对话中没说的部分。用户明确说过的条件始终优先，不得用默认条件放宽。不增加场地、不改变顺序、不减少块数。
这里没有列出的必要条件照常用 ask 追问，不要推测习惯。默认条件不代表用户同意建单、挂任务、付款或极速。`;
}
