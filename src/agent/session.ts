import { businessMessages, conversationTopic } from './conversation.ts';
import { checkMaxPrice, makeDraft } from './draft.ts';
import { inspectCourts } from './inventory.ts';
import { canUseTool } from './policy.ts';
import { badReply, history, questions } from './prompt.ts';
import type { AgentConfig, AgentReads, AgentReply, BookingAction, BookingDraft, BookingParams, Inventory } from './types.ts';
import { branchAllowed, readWorkflow } from './workflow.ts';

type Conditions = Pick<BookingParams, 'date' | 'window' | 'courts' | 'courtsNeeded' | 'maxPrice' | 'daysBefore' | 'at' | 'until'> &
  { intervalSeconds?: number };
type Field = keyof Conditions;
type DraftInput = Conditions & { action: BookingAction };

/** 只含校验过的选场条件和上次选中的场号。库存、报价、手机号和授权勾选都不进入会话。 */
export type BookingSession = {
  stadiumId: number;
  draft?: DraftInput;
  selected?: string[];
  /** 页面还带着之前的对话，服务端已没有对应草稿。收到完整的新条件后解除。 */
  stale?: boolean;
};

const baseFields: Field[] = ['date', 'window', 'courts', 'courtsNeeded', 'maxPrice'];
const watchFields: Field[] = ['until', 'intervalSeconds'];
const releaseFields: Field[] = ['daysBefore', 'at'];
const prepare = { book: 'prepareBooking', watch: 'prepareWatchTask', release: 'prepareReleaseTask' } as const;

const texts = {
  expired: '上一份方案已失效，请在一条消息里重新说明日期、时段、场地顺序和块数，或新建对话。',
  selection: '无法确定你指的是哪几块场，请直接写出场号，例如 B7、B4。',
  watchOnly: '当前方案不是捡漏任务，没有轮询间隔和截止时间。要改成捡漏请直接说明。',
  releaseOnly: '当前方案不是定时抢场，没有提前天数和开抢时刻。要改成定时抢场请直接说明。',
  price: '这个金额指整单原价上限，还是卡价条件？请写明，例如“原价上限 400 元”或“整单卡价不超过 380 元”。',
  inventory: '未能确认完整场次或卡价，请先核对登录态、本人订单及场次矩阵。未提交任何操作。',
};

const court = '[ABV]\\s*(?:10|[1-9])(?!\\d)';
const courtList = `${court}(?:[\\s、,和与及/>›]*${court})*`;
const day = '(?:\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}\\s*月\\s*\\d{1,2}\\s*[日号]?|\\d{1,2}\\s*[日号]|\\d{1,2}/\\d{1,2}' +
  '|大后天|[今明后][天晚早]|元旦|(?:[本这下]+个?)?(?:周|星期|礼拜)[一二三四五六日天末]|[本这下]周)';
const clock = '(?:(?:凌晨|早上?|上午|中午|下午|傍晚|晚上?)\\s*)?(?:\\d{1,2}|[一二两三四五六七八九十]{1,3})\\s*(?::\\d{2}|点半?)';
const range = '\\d{1,2}\\s*(?::00|点)?\\s*[-–—~到至]\\s*\\d{1,2}(?!\\d)\\s*(?::00|点)?';
const nouns = '(?:其他|其它|其余|别的|剩下|场地|顺序|块数|数量|日期|时间|时段|价格|原价|卡价|扣卡|上限|限额|预算|条件|间隔|截止|[和与及、的都也]|全部)+';
const adjust = '(?:改|换|调|设)?(?:成|为|到|至|在)?\\s*';

const count: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4 };
const codes = (text: string) => (text.match(new RegExp(court, 'gi')) ?? []).map(c => c.replace(/\s/g, '').toUpperCase());
const unique = <T>(items: T[]) => [...new Set(items)];

const cardTopic = '(?:卡|会员价|折后|折扣|打折|扣款|付款|支付|实付|到手)';
const originalTopic = '(?:原价|全价)';
const priceLabel = '(?:上限|预算|限额|限价|总价|价格|价钱)';
const limit = `(?:${priceLabel}|${cardTopic}|${originalTopic}|不超过|别超过?|超过|最[多高]|至多|控制在|低于|小于|少于|不到|不[高大]于|[<≤¥])`;
/** 排除日期、钟点、秒数、块数等其他用途的数字。 */
const amount = '(?<![\\d.])(?![1-4]\\s*块(?!钱))(\\d+(?:\\.\\d+)?)(?![\\d.])(?!\\s*[片天点秒小个场次折%月日号:/])(?!\\s*[-–—~到至]\\s*\\d{1,2}(?!\\d))' +
  '((?:\\s*(?:元|块钱?))?(?:\\s*(?:以内|以下|之内|封顶))?)';
const priceWords = new RegExp(`整单|总计|合计|${originalTopic}|${priceLabel}|不超过|别超过?|超过|最[多高]|至多|控制在|低于|小于|以内|以下|之内|封顶|[降升元¥]`, 'g');
const noLimit = new RegExp(`不限价|不限(?:制)?(?:整单|原价|的)*${priceLabel}|(?:取消|去掉|不设|不要|没有?)(?:整单|原价|的)*${priceLabel}|${priceLabel}(?:就|都)?(?:取消|去掉|不要|不设)(?=了|吧|[\\s,。;!]|$)`);
const cardWords = /卡后?价|会员价|折[后扣]价?|打折|储值卡|会员卡|[扣刷用]卡|扣款|付款|支付|实付|到手价?|报价|自动|卡/g;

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
 */
function readPrices(text: string, seen: boolean, answering = false) {
  const original: number[] = [];
  const cardAmounts: number[] = [];
  const blocks: number[] = [];
  const found = { original, cardAmounts, blocks, mentioned: false, removed: false, unclear: false, rest: '' };
  const cardAmount = new RegExp(`${cardTopic}[^\\d,。;]{0,12}${amount}`);
  const clauses = text.split(/(?<=[,。;!?\n])/);
  found.rest = clauses.map((clause, i) => {
    const later = clauses.slice(i + 1).join('');
    let from = 0;
    let owner: ReturnType<typeof topicOf>;
    let rest = '';
    for (const m of clause.matchAll(new RegExp(amount, 'g'))) {
      const before = clause.slice(from, m.index);
      const chained = owner && /^[^\d]{0,3}[改换调降提变升到]/.test(before);
      if (!m[2].replace(/\s|块$/g, '') && !chained && !new RegExp(`${limit}[^\\d]{0,10}$`).test(before)) continue;
      const end = m.index + m[0].length;
      const after = clause.slice(end) + later;
      const labelled = new RegExp(priceLabel).test(before);
      let topic = topicOf(before) ?? (chained && !labelled ? owner : undefined);
      if (!topic) {
        const following = new RegExp(`^\\s*的?\\s*(?:整单|合计)?\\s*${cardTopic}`).test(after) && !labelled;
        if (answering || (following && !cardAmount.test(after))) topic = 'card';
        // 后文的卡价另有金额时，这里才能按原价理解，例如“上限 500，卡价不超过 380”。
        else if (seen || owner || (new RegExp(cardTopic).test(after) && !cardAmount.test(after))) found.unclear = true;
        else topic = 'original';
      }
      if (topic === 'original' || topic === 'both') {
        found.mentioned = true;
        if (chained) original.pop();
        original.push(Number(m[1]));
      }
      if (topic === 'card' || topic === 'both') cardAmounts.push(Number(m[1]));
      owner = topic ?? owner;
      rest += before + ' ';
      from = end;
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
    const aboutCard = new RegExp(cardTopic).test(clause);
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
function readChange(message: string, session: BookingSession, cardSeen: boolean, answering: boolean) {
  const old = session.draft;
  const fields = new Set<Field>();
  const values: Partial<Conditions> = {};
  const text = message.normalize('NFKC');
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
    const next = typed.length && old ? changedCourts(rest, typed, old.courts) : undefined;
    mention('courts', next ? [next] : []);
    take(courtList);
  }

  const seconds = take('(?:(?:每隔?|间隔|轮询)[^\\d,。;]{0,6}?)?(\\d+)\\s*秒(?:钟)?(?:[查刷]新?)?(?:一次)?').map(m => Number(m[1]));
  if (seconds.length || /间隔|轮询|频率|秒|每.{0,3}分钟/.test(rest)) mention('intervalSeconds', seconds);

  const perCourt = /每[块片]|单价|单块/.test(rest);
  // 说了哪一种价格不变，没写明的金额就只可能是另一种。原价不变时仍须写明，不能猜成卡价。
  const originalKept = /原价|上限|限额|预算|价格/.test(unchanged);
  const prices = readPrices(rest, originalKept || (cardSeen && !/卡/.test(unchanged)), answering);
  ({ rest } = prices);
  if (prices.mentioned) mention('maxPrice', perCourt ? [] : prices.original);

  // 开抢和截止时刻里也有日期与钟点，先取走，避免误认作改了打球日期或时段。
  if (/提前.{0,4}天/.test(rest)) fields.add('daysBefore');
  if (/开抢|开售/.test(rest)) fields.add('at');
  if (/[盯捡].{0,4}小时/.test(rest) || new RegExp(`截止|(?:[盯捡]|捡漏)到\\s*(?:${day}|${clock})`).test(rest)) fields.add('until');
  const task = rest;
  take(`(?:${clock})\\s*(?:开抢|开售|开始抢)|(?:开抢|开售)(?:时间|时刻|改|换|调|设|在)${adjust}(?:${day})?\\s*(?:${clock})|提前\\s*[^\\s天]{1,2}\\s*天`);
  take(`(?:截止|[盯捡]到|捡漏到)(?:时间|时刻)?${adjust}(?:${day})?\\s*(?:${clock})?|(?:${day})?\\s*(?:${clock})\\s*(?:截止|停止)`);

  const days = take(day);
  const ranges = take(range).map(m => m[0]);
  const isDate = (text: string) => Number(text.match(/\d+/g)![1]) > 24;
  if (days.length || ranges.some(isDate) || /\d{1,2}-\d{1,2}\s+\d{1,2}/.test(text) || /日期|换.{0,2}天|第二天|[前后]一天/.test(rest)) fields.add('date');
  if (ranges.some(r => !isDate(r)) || days.some(d => /[晚早]$/.test(d[0])) || new RegExp(clock).test(rest) ||
      /时段|[上下]午|中午|早上|晚上|晚场|(?<![盯捡].{0,4})小时|[早晚]一?点|推迟|提早/.test(rest)) {
    const [start, end] = ranges.length === 1 ? ranges[0].match(/\d{1,2}/g)!.map(Number).filter(n => n) : [];
    // 小于 13 的钟点可能指上午或晚上，由模型结合上下文判断。
    mention('window', start >= 13 && end <= 23 && !new RegExp(clock).test(rest) ? [[`${start}:00`, `${end}:00`]] : []);
  }

  const relative = /加|多|少|减|再/.test(rest);
  const blocks = take('(?<![\\d.第])([一二两三四1-4])\\s*(?:块|片|个?场(?![次馆]))(?!钱)(?:场地?)?').map(m => count[m[1]] ?? Number(m[1]));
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
    const selected = session.selected ?? [];
    const word = reference[1] ?? (/[块片]/.test(reference[0]) ? '一' : '些');
    selection = selected.length > 0 && (/[几些]/.test(word) || (count[word] ?? Number(word)) === selected.length);
    mention('courts', [[...selected]]);
    mention('courtsNeeded', [selected.length]);
  }

  const filler = /只|仅|就|请|帮|把|将|给|我|要|想|改|换|调|整|设|置|成|为|到|的|吧|一下|了|方案|间隔|时间|时段|时刻|块数|场地|按|顺序|去掉|排除|加上|增加|不要(?=\s|$)|挂|(?:捡漏|定时抢场|定时|抢场)(?:任务)?|预约|下单|订(?!单)|[\s,。;!、:]/g;
  // 没写明动作的“两块卡价……”与草稿块数不同时，不能替用户决定要不要改块数。
  const blocksUnclear = !fields.has('courtsNeeded') && prices.blocks.some(n => n !== old?.courtsNeeded);
  const complete = !prices.cardAmounts.length && actions.size < 2 && fields.size + actions.size > 0 && (!reference || actions.size === 1) &&
    [...fields].every(f => values[f] !== undefined) && !rest.replace(filler, '');
  return { fields, values, actions, complete, typed, prices, blocksUnclear, text, reference: Boolean(reference), selection };
}

/** 草稿只取白名单字段。默认截止随日期和时段变化，不能当作用户指定的时刻固定下来。 */
function remember(draft: BookingDraft, config: AgentConfig, now: number): DraftInput {
  const { params } = draft;
  const all = { ...params, intervalSeconds: params.intervalMs === undefined ? undefined : params.intervalMs / 1000 };
  const input = conditions(draft.action, all);
  if (!input.until) return input;
  const { until, ...rest } = input;
  return makeDraft(rest, config, now).params.until === until ? rest : input;
}

function conditions(action: BookingAction, from: Conditions): DraftInput {
  const fields = [...baseFields, ...(action === 'watch' ? watchFields : action === 'release' ? releaseFields : [])];
  return structuredClone({ action, ...Object.fromEntries(fields.filter(f => from[f] !== undefined).map(f => [f, from[f]])) }) as DraftInput;
}

/** 用户在方案卡上手改的原价上限写回草稿，只改这一项。会话已失效时没有草稿可改，按失效处理。 */
export function editMaxPrice(previous: BookingSession | undefined, maxPrice: unknown, config: AgentConfig): BookingSession {
  checkMaxPrice(maxPrice, config);
  if (previous?.stadiumId !== config.stadiumId || !previous.draft) return previous ?? { stadiumId: config.stadiumId, stale: true };
  return { ...previous, draft: { ...previous.draft, maxPrice } };
}

const selectionKey = (p: Conditions) => JSON.stringify(baseFields.map(f => p[f]));

/**
 * 在单次决策前后应用会话。用户没有点名的条件一律取旧草稿，模型只决定点名的部分。
 * 会话不含任何授权，返回的仍是待确认草稿，建单、极速和扣卡由页面重新勾选。
 */
export async function sessionReply(
  previous: BookingSession | undefined, raw: unknown, config: AgentConfig,
  { reads, now = Date.now() }: { reads: AgentReads; now?: number },
  decide: (reads: AgentReads) => Promise<AgentReply>,
): Promise<{ value: BookingSession; result: AgentReply }> {
  const messages = businessMessages(history(raw));
  const message = messages.at(-1)!.content;
  const known = previous?.stadiumId === config.stadiumId ? previous : undefined;
  const session: BookingSession = known ?? { stadiumId: config.stadiumId, stale: messages.length > 1 };
  // 普通对话不识别条件，也不改动会话里的草稿。
  if (conversationTopic(message)) return { value: session, result: await decide(reads) };
  const old = session.draft;
  const ask = (text: string) => ({ value: session, result: { action: 'ask' as const, text } });

  const cardSeen = messages.slice(0, -1).some(m => m.role === 'user' && readPrices(m.content.normalize('NFKC'), false).cardAmounts.length);
  const change = readChange(message, session, cardSeen, messages.at(-2)?.content === questions.cardPrice);
  if (change.reference && !change.selection) return ask(session.stale ? texts.expired : texts.selection);

  // 同一条消息内共用一次场次查询，下一条消息重新读取。
  const cache = new Map<string, ReturnType<AgentReads['matrix']>>();
  const shared: AgentReads = {
    matrix(date) {
      const records = cache.get(date) ?? reads.matrix(date);
      cache.set(date, records);
      return records;
    },
    quote: (date, cells) => reads.quote(date, cells),
  };

  const save = (reply: AgentReply): { value: BookingSession; result: AgentReply } => {
    if (!('params' in reply)) return { value: session, result: reply };
    const draft = remember(reply, config, now);
    const sameSlot = old?.date === draft.date && old.window.join() === draft.window.join();
    const kept = sameSlot && session.selected?.every(c => draft.courts.includes(c)) ? session.selected : undefined;
    const selected = reply.inventory?.selected ?? kept;
    return { value: { stadiumId: config.stadiumId, draft, ...(selected ? { selected: [...selected] } : {}) }, result: reply };
  };

  const { text, fields, values, prices } = change;
  if (old && prices.unclear) return ask(texts.price);
  if (old && change.blocksUnclear) return ask(questions.courtsNeeded);
  if (!old) {
    const reply = await decide(shared);
    // 第一份方案没有旧上限可恢复。模型把卡价写成原价时先追问，不能把它保存为后续默认上限。
    if ('params' in reply && reply.params.maxPrice !== undefined &&
        prices.cardAmounts.includes(reply.params.maxPrice) && !prices.original.includes(reply.params.maxPrice)) return ask(texts.price);
    // 此时的草稿可能照着旧对话拼出，没有可核对的依据，只接受条件齐全的新需求。
    if ('params' in reply && session.stale && baseFields.some(f => f !== 'maxPrice' && !fields.has(f))) return ask(texts.expired);
    return save(reply);
  }

  // “够就订，不够就捡漏”在后续改条件时仍然有效，说过的分支都可以走。
  const flow = readWorkflow(messages);
  const branches = (['book', 'watch', 'release'] as const).filter(b => flow.mode === 'conditional' && flow[b]);
  const actions = new Set<BookingAction>([...change.actions, ...branches]);
  let [action = old.action] = change.actions.size === 1 ? change.actions : [];
  // 换了选场条件就要重新走一遍条件分支，卡价条件也由单次决策核对，这两种情况不能就地修改。
  const taskOnly = action === old.action && [...fields].every(f => !baseFields.includes(f));
  const local = change.complete && !flow.card && flow.mode !== 'unclear' && (flow.mode !== 'conditional' || taskOnly) &&
    (action === 'preview' || branchAllowed(flow, action));

  let reply: Extract<AgentReply, { params: unknown }> | undefined;
  let note = '';
  const next: DraftInput = { ...old, ...values };
  if (!local) {
    const decided = await decide(shared);
    if (!('params' in decided)) return save(decided);
    reply = decided;
    const model = remember(decided, config, now);
    // 单次决策可能在时刻说明后附加提示，改回旧条件时一并保留。
    note = decided.timing.slice(makeDraft(model, config, now).timing.length);
    for (const field of fields) if (values[field] === undefined) Object.assign(next, { [field]: model[field] });
    // 只有用户明说取消才去掉上限，模型漏传时沿用旧值。
    if (prices.removed) next.maxPrice = undefined;
    else if (next.maxPrice === undefined) next.maxPrice = old.maxPrice;
    // 不接受用户没提过的场地。只调整先后时，也不能少掉原来的场地。
    const open = /[ABV]\s*区|全部|所有|任意|都[行可]|其他|别的|VIP|[ABV]\s*\d+\s*[-–~到至]/i.test(text);
    const reorder = /优先|前面|最前|反过来/.test(text) && !/换|改成|只|不要|去掉|排除|删|按/.test(text);
    if ((!open && next.courts.some(c => !old.courts.includes(c) && !change.typed.includes(c))) ||
        (reorder && old.courts.some(c => !next.courts.includes(c)))) return ask(questions.courts);
    // 没点名动作却在改条件时，动作也不能变。试算不生成任务卡，可作为条件不满足时的结果。
    action = actions.has(model.action) || (actions.size ? model.action === 'preview' : (!fields.size && !prices.cardAmounts.length) || change.reference)
      ? model.action : old.action;
  }
  // “仅查询”“先不订”对旧草稿同样有效，不能因为只改了条件就恢复成订场或任务方案。
  if (action !== 'preview' && !branchAllowed(flow, action)) action = 'preview';
  if (flow.mode === 'query' && [...watchFields, ...releaseFields].some(f => fields.has(f))) return ask(questions.action);
  // 决策中断时只有带说明的试算，不能补成任务或订场方案，也不改动会话里的旧草稿。
  const interrupted = reply?.action === 'preview' && Boolean(note);
  if (interrupted) action = 'preview';
  if (!interrupted && action !== 'watch' && watchFields.some(f => fields.has(f))) return ask(texts.watchOnly);
  if (!interrupted && action !== 'release' && releaseFields.some(f => fields.has(f))) return ask(texts.releaseOnly);

  const build = (target: BookingAction) => makeDraft(conditions(target, next), config, now);
  let draft: BookingDraft;
  try {
    draft = build(action);
  } catch (error) {
    if (error instanceof Error && error.message !== badReply) return ask(error.message);
    throw error;
  }

  // 模型按错误条件得出的“不合适”不算数。条件纠正后，用户说过的分支要重新选一次。
  const reselect = reply?.action === 'preview' && action === 'preview' && !interrupted && flow.mode === 'conditional' &&
    !change.actions.has('preview') && selectionKey(reply.params) !== selectionKey(draft.params);
  // 单独挂任务不查库存。只有本轮按库存决定要挂任务时，才需要核对库存是否支持这个动作。
  const checked = action === 'book' || action === 'preview' || (reply?.action === action && Boolean(reply.inventory));
  let inventory: Inventory | undefined;
  if (checked && reply && selectionKey(reply.params) === selectionKey(draft.params)) inventory = reply.inventory;
  // 有卡价条件而模型只做了试算时，还缺报价，重新核对后才能给出订场方案。
  if (flow.card && action === 'book' && inventory?.cardPrice === undefined) inventory = undefined;
  if (checked && !inventory) {
    try {
      const snapshot = await inspectCourts(draft.params, shared, config.maxPrice);
      inventory = snapshot.info;
      if (inventory.status === 'available' && (reply?.inventory?.cardPrice !== undefined || (flow.card && (action !== 'preview' || reselect))))
        inventory.cardPrice = await shared.quote(draft.params.date, snapshot.cells);
    } catch {
      throw new Error(texts.inventory);
    }
  }
  if (inventory && (reselect || (action !== 'preview' && !canUseTool(prepare[action], inventory, flow)))) {
    // 库存或卡价与动作不符时，仅在用户说过另一种安排时切换，否则只展示试算。
    const fallback = (['book', 'watch', 'release'] as const).find(a => actions.has(a) && canUseTool(prepare[a], inventory, flow));
    draft = build(fallback ?? 'preview');
  }
  const isTask = (a?: BookingAction) => a === 'watch' || a === 'release';
  if (draft.action === reply?.action || (isTask(draft.action) && isTask(reply?.action))) draft.timing += note;
  const saved = save(inventory ? { ...draft, inventory } : draft);
  return interrupted ? { ...saved, value: session } : saved;
}
