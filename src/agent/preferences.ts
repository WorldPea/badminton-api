import fs from 'node:fs';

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
export function loadPreferences(file: string | URL = new URL('../../preferences.local.json', import.meta.url)): Preferences | undefined {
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

const phrase = /按照?(?:我(?:平时)?的习惯|平时的习惯|(?:我的)?老规矩)/g;
const item = '[ABV]\\s*(?:\\d{1,2}(?!\\d)|区)';
const list = `${item}(?:[\\s、和与及/]*${item})*`;
const exclusions = [
  // “不要 B7 以外的”意思相反，“除了 B7 再加一块”不是排除，都不在这里识别。
  `(?<!要)(?:(?:不要?|别)[用选订要]?|去掉|排除)\\s*(${list})(?!\\s*要(?!\\s*[ABV]))(?!.*(?<!另)外)`,
  `除了?\\s*(${list})\\s*(?:[以之]?外)?(?!.*(?:还(?!是)|[再也另加]))`,
  `(${list})\\s*都?(?:不要|去掉|排除|除外)了?(?=[\\s,。;!]|$)`,
].map(source => new RegExp(source, 'gis'));

/** 取出能确定的场地排除项，text 是剩下的文字。 */
function takeExclusions(message: string) {
  const excluded: string[] = [];
  let text = message.normalize('NFKC');
  for (const pattern of exclusions) {
    text = text.replace(pattern, (_all, found: string) => {
      excluded.push(...found.match(new RegExp(item, 'gi'))!.map(c => c.replace(/\s/g, '').toUpperCase()));
      return ' ';
    });
  }
  return { text, excluded };
}

// 触发语前面只能是这些词。出现其他内容时可能是转述、假设或否定，不启用。
const lead = new RegExp([
  '请|麻烦|帮|给|我们?|那|就|还是|仍|都|直接|继续|[这本]次|想|需?要|预?订|预?约|抢|查|看|试算|捡漏|定时|一下|打球',
  '其[他它余]的?|剩下的?|大?[今明后][天晚早]|[这本下]+个?(?=周|星期|礼拜)|(?:周|星期|礼拜)[一二三四五六日天末]?|元旦',
  '上午|中午|下午|傍晚|白天|[早晚]上?|[场的把]|[\\s\\dABV:年月日号点半一二两三四五六七八九十块片区到至~/、-]',
].join('|'), 'gi');
const referred = /^\s*(?:预?订|预?约|抢|挂|下单|选)?\s*(?:[过了的是指吗呢么嘛会能行可怎对?])/;

/** 仅在当前消息明确要求按习惯办理时为真。否定、引用、提问等不确定的说法一律不算。 */
export function usesPreferences(message: string): boolean {
  const { text: unquoted } = takeExclusions(message.normalize('NFKC').replace(/“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|《[^》]*》|"[^"]*"|'[^']*'|`[^`]*`/g, ' '));
  const text = unquoted.replace(/有没有|不[够足]|不超过|不要?拆场|别的/g, ' ');
  const found = [...text.matchAll(phrase)];
  return found.length > 0 &&
    !/[“”‘’「」『』《》"'`]/.test(text) &&
    !/[不别没勿甭非未否]|说|问|意思|什么|怎么|如何|解释|[例比]如|几点|算了|取消|作废|上次|昨/.test(text) &&
    !/习惯|规矩/.test(text.replace(phrase, ' ')) &&
    found.every(m => {
      const before = text.slice(0, m.index).split(/[,。;!?\n]/).at(-1)!;
      return !before.replace(lead, '') && !referred.test(text.slice(m.index + m[0].length));
    });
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

/** 用户给了钟点或说法含糊时不补时段。只说上午、晚上等，仅保留完全落在其中的时段。 */
function windowFilter(message: string): (window?: Window) => Window | undefined {
  // 日期、开抢时刻和截止时刻里的数字不是打球时段。
  const text = message
    .replace(/\d{4}-\d{1,2}-\d{1,2}|(?<!\d)\d{1,2}[-/](?:2[5-9]|3[01])(?!\d)/g, ' ')
    .replace(new RegExp(`(?:早上?|上午|中午|下午|晚上?)?\\s*${clock}\\s*(?:开抢|开售|截止|停止)|(?:开抢|开售|截止|[盯捡]到|捡漏到)[^,。;]{0,8}?${clock}`, 'g'), ' ');
  if (new RegExp(`${clock}|\\d\\s*[-–—~到至]\\s*\\d|时段|时间|小时|钟头|打到|傍晚|凌晨|[早晚]一?点|推迟|提早`).test(text)) return () => undefined;
  const named = periods.filter(([pattern]) => pattern.test(text));
  return window => window && named.every(([, fits]) => fits(hour(window[0]), hour(window[1]))) ? window : undefined;
}

/** 先保留这次明确指定的条件，场地排除和区域限制只能缩小原白名单。 */
export function preferencePlan(message: string, preferences: Preferences | undefined): {
  defaults?: Preferences; missing?: 'courts' | 'courtsNeeded';
} {
  if (!preferences || !usesPreferences(message)) return {};
  const { text, excluded } = takeExclusions(message);

  const typed = new Set((text.match(/[ABV]\s*\d+/gi) ?? []).map(c => c.replace(/\s/g, '').toUpperCase()));
  const zones: string[] = [];
  const others = text.replace(/[ABV](?:[\s、和与及/]*[ABV])*\s*区/gi, found => {
    zones.push(...found.toUpperCase().match(/[ABV]/g)!);
    return ' ';
  });
  const unclear = /[ABV]|优先|顺序|[反倒]过来|任意|随便|都[行可]|所有|全部|哪块|\d\s*号场/i.test(others) ||
    (zones.length > 0 && /还(?!是)|[也再加或先]/.test(others));
  const allowed = unclear ? undefined : preferences.courts?.filter(c =>
    !excluded.includes(c) && !excluded.includes(c[0] + '区') && (!zones.length || zones.includes(c[0])));
  const courts = allowed?.length ? allowed : undefined;

  const counted = new RegExp(`(?<![\\d周期拜])(?:\\d|${digit}|[几多单双俩])\\s*[块片个场]|块数`).test(text);
  const limit = courts?.length ?? (typed.size || Infinity);
  const { courtsNeeded } = preferences;
  const fit = windowFilter(text);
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
  return `用户本条消息要求按习惯办理，可用的默认条件只有：${defaults}。
默认条件只补用户在对话中没说的部分。用户明确说过的条件始终优先，不得用默认条件放宽。不增加场地、不改变顺序、不减少块数。
这里没有列出的必要条件照常用 ask 追问，不要推测习惯。默认条件不代表用户同意建单、挂任务、付款或极速。`;
}
