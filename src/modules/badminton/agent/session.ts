import { businessMessages, conversationTopic, isFollowUp, type Topic } from './conversation.ts';
import { checkMaxPrice, makeDraft } from './draft.ts';
import { inspectCourts } from './inventory.ts';
import { taskPriceQuestion, taskWouldDropPrice } from './loop.ts';
import { futurePrice } from './planExecution.ts';
import { independentBooking } from './planGuard.ts';
import { canUseTool } from './policy.ts';
import { plain, preferencePlan, preferenceScope, readCourts, startsOver, usesPreferences, type Preferences } from './preferences.ts';
import { badReply, draftText, history, questions } from './prompt.ts';
import {
  assumedNote, checkFirst, priceQuestion, readChange, readPrices, readRequest, unsureNote, type Conditions, type DraftInput, type Field,
} from './semantics.ts';
import type { AgentConfig, AgentReads, AgentReply, BookingAction, BookingDraft, Inventory } from './types.ts';
import { branchAllowed, readWorkflow } from './workflow.ts';

/** 只含校验过的选场条件和上次选中的场号。库存、报价、手机号和授权勾选都不进入会话。 */
export type BookingSession = {
  stadiumId: number;
  draft?: DraftInput;
  selected?: string[];
  /** 页面还带着之前的对话，服务端已没有对应草稿。收到完整的新条件后解除。 */
  stale?: boolean;
  /** 失效后重新指定偏好或说全条件，从这一轮起算，不能把页面回传的过期条件重新带入。 */
  freshTurns?: number;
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
  price: priceQuestion,
  inventory: '未能确认完整场次或卡价，请先核对登录态、本人订单及场次矩阵。未提交任何操作。',
};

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

const isFull = (fields: Set<Field>) => baseFields.every(f => f === 'maxPrice' || fields.has(f));

function activeMessages<T extends { role: string; content: string }>(messages: T[], session: BookingSession) {
  if (session.stale) return messages.slice(-1);
  if (session.freshTurns !== undefined) messages = messages.slice(-2 * session.freshTurns - 1);
  if (session.draft) return messages;
  const reset = messages.findLastIndex(m => m.role === 'user' && startsOver(m.content));
  return messages.slice(Math.max(0, reset));
}

const selectionKey = (p: Conditions) => JSON.stringify(baseFields.map(f => p[f]));

type SessionOptions = {
  reads: AgentReads; now?: number; readPreferences?: () => Preferences | undefined;
  /** 已经判定按业务处理时传 null，省略时自行识别普通对话。 */
  topic?: null;
};
/** 单次决策。readPreferences 省略时本次不能使用习惯。 */
type Decide = (reads: AgentReads, readPreferences?: () => Preferences | undefined, active?: ChatMessage[]) => Promise<AgentReply>;

/** 去掉这条消息明确排除的场地。剩下的超出点名范围时返回 undefined。 */
function permitted(found: ReturnType<typeof readCourts>, courts: string[], known: string[]): string[] | undefined {
  const { text, typed, zones, excluded, doubtful } = found;
  const listed = (list: string[], c: string) => list.includes(c) || list.includes(c[0] + '区');
  const left = courts.filter(c => !listed(excluded, c));
  // “只要 B 区”是在缩小范围，“加上 B 区”则原来的场地仍可用。
  const allowed = zones.length && !/其他|别的|加|优先/.test(text) ? typed : [...known, ...typed];
  return left.length && left.every(c => !listed(doubtful, c) && (zones.includes(c[0]) || allowed.includes(c))) ? left : undefined;
}

/** 旧客户端没有会话。之前没出过方案时，同样核对第一份草稿，之后仍由单次决策处理。 */
export async function statelessReply(raw: unknown, config: AgentConfig, options: SessionOptions, decide: Decide): Promise<AgentReply> {
  const messages = history(raw);
  if (messages.some(m => m.role === 'assistant' && draftText.test(m.content))) {
    const limitation = taskPriceQuestion(messages);
    if (limitation) return limitation;
    const reply = await decide(options.reads, options.readPreferences);
    if (!('params' in reply)) return reply;
    // 旧客户端没有服务端草稿，不能从已经查过的结果里直接删场地。
    const limit = readCourts(messages.at(-1)!.content);
    const { courts } = reply.params;
    return (limit.zones.length || limit.excluded.length) && permitted(limit, courts, courts)?.length !== courts.length
      ? { action: 'ask', text: questions.courts } : reply;
  }
  return (await sessionReply({ stadiumId: config.stadiumId }, raw, config, options, decide)).result;
}

export type ChatMessage = { role: 'user' | 'assistant'; content: string };

/** 一个会话标识对应的全部内容。两部分分开存放，订场只读写 booking，普通问答只读写 chat。 */
export type Conversation = {
  booking?: BookingSession;
  /** 最近连续的普通问答：用户原话和页面上显示过的最终文字。收到业务请求就清空，所以只要存在，上一轮就是普通问答。 */
  chat?: { topic: Topic; messages: ChatMessage[] };
};

const maxChatTurns = 5;
const maxChatLength = 3000;

export function rememberChat(messages: ChatMessage[], topic: Topic): NonNullable<Conversation['chat']> {
  const kept = messages.slice(-2 * maxChatTurns);
  while (kept.length > 2 && kept.reduce((sum, m) => sum + m.content.length, 0) > maxChatLength) kept.splice(0, 2);
  return { topic, messages: kept };
}

/**
 * 带会话标识的入口，先决定这条消息是普通问答还是业务，再交给对应的一侧。
 * 追问只在上一轮是普通问答时沿用它的主题，否则按业务处理。
 * 业务出错也要写入会话，因此错误放在 result 里返回。草稿保持不变，只是上一轮不再是普通问答。
 */
export async function conversationReply(
  previous: Conversation | undefined, raw: unknown, config: AgentConfig, options: SessionOptions,
  decide: (messages: ChatMessage[], topic: Topic | null) => Decide,
): Promise<{ value: Conversation; result: { reply: AgentReply } | { error: unknown } }> {
  const all = history(raw) as ChatMessage[];
  const { booking, chat } = previous ?? {};
  const latest = all.at(-1)!;
  const topic = (isFollowUp(latest.content) ? chat?.topic : conversationTopic(latest.content)) ?? null;
  if (topic) {
    // 只接续本会话已检查过的回答，不能从请求体恢复过期或其他会话的问答。
    const messages = [...(chat?.messages ?? []), latest];
    const reply = await decide(messages, topic)(options.reads);
    if (reply.action !== 'text') throw new Error(badReply);
    return { value: { booking, chat: rememberChat([...messages, { role: 'assistant', content: reply.text }], topic) }, result: { reply } };
  }
  const messages = businessMessages(all, true);
  try {
    const { value, result } = await sessionReply(booking, messages, config, { ...options, topic: null },
      (reads, preferences, active) => decide(active ?? messages, null)(reads, preferences));
    return { value: { booking: value }, result: { reply: result } };
  } catch (error) {
    return { value: { booking }, result: { error } };
  }
}

/**
 * 在单次决策前后应用会话。用户没有点名的条件一律取旧草稿，模型只决定点名的部分。
 * 会话不含任何授权，返回的仍是待确认草稿，建单、极速和扣卡由页面重新勾选。
 */
export async function sessionReply(
  previous: BookingSession | undefined, raw: unknown, config: AgentConfig,
  { reads, now = Date.now(), readPreferences, topic }: SessionOptions, decide: Decide,
): Promise<{ value: BookingSession; result: AgentReply }> {
  const messages = businessMessages(history(raw));
  const message = messages.at(-1)!.content;
  const known = previous?.stadiumId === config.stadiumId ? previous : undefined;
  let session: BookingSession = known ?? { stadiumId: config.stadiumId, stale: messages.length > 1 };
  const old = session.draft;
  const limitation = taskPriceQuestion(messages, old?.action === 'watch' || old?.action === 'release');
  if (limitation) return { value: session, result: limitation };
  // 普通对话不识别条件，也不改动会话里的草稿。
  if (topic !== null && conversationTopic(message)) return { value: session, result: await decide(reads) };
  const scope = activeMessages(messages, session);
  const cardSeen = scope.slice(0, -1).some(m => m.role === 'user' && readPrices(plain(m.content), false).cardAmounts.length);
  const change = readChange(message, { ...old, selected: session.selected }, cardSeen, scope.at(-2)?.content === questions.cardPrice);
  if (session.stale && !change.reference && (isFull(change.fields) || usesPreferences(message))) {
    session = { stadiumId: config.stadiumId, freshTurns: 0 };
  }
  // 页面只回传最近五轮追问或草稿，不包含本地视图和普通问答。
  const afterTurn = (value: BookingSession): BookingSession => {
    if (session.freshTurns === undefined) return value;
    const { freshTurns: _, ...rest } = value;
    return session.freshTurns < 4 ? { ...rest, freshTurns: session.freshTurns + 1 } : rest;
  };
  const ask = (text: string) => ({ value: afterTurn(session), result: { action: 'ask' as const, text } });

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
    if ((reply.action === 'watch' || reply.action === 'release') && taskWouldDropPrice(message)) return ask(futurePrice);
    if (!('params' in reply)) return reply.action === 'ask' ? ask(reply.text) : { value: session, result: reply };
    const draft = remember(reply, config, now);
    const sameSlot = old?.date === draft.date && old.window.join() === draft.window.join();
    const kept = sameSlot && session.selected?.every(c => draft.courts.includes(c)) ? session.selected : undefined;
    const selected = reply.inventory?.selected ?? kept;
    return { value: afterTurn({ stadiumId: config.stadiumId, draft, ...(selected ? { selected: [...selected] } : {}) }), result: reply };
  };

  const { text, fields, values, prices } = change;
  if (old && prices.unclear) return ask(texts.price);
  if (old && change.blocksUnclear) return ask(questions.courtsNeeded);
  // “够就订，不够就捡漏”在后续改条件时仍然有效，说过的分支都可以走。
  const flow = readWorkflow(scope);
  const branches = (['book', 'watch', 'release'] as const).filter(b => flow.mode === 'conditional' && flow[b]);
  /** 单次决策可能在时刻说明后附加提示，改用用户的条件时一并保留。 */
  const taskNote = (decided: BookingDraft, model: DraftInput) => decided.timing.slice(makeDraft(model, config, now).timing.length);

  /** 按最终条件生成草稿。条件或动作与模型给的不同时，重新核对库存和卡价。 */
  const finish = async ({ action, next, reply, note, actions, interrupted }: {
    action: BookingAction; next: DraftInput; reply?: Extract<AgentReply, { params: unknown }>; note: string;
    actions: Set<BookingAction>; interrupted: boolean;
  }) => {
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
    const checked = action === 'book' || action === 'preview' || (action === 'watch' && flow.shortBy !== undefined) ||
      (reply?.action === action && Boolean(reply.inventory));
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
    const allowed = (a: keyof typeof prepare) => canUseTool(prepare[a], inventory, flow, draft.params.courtsNeeded);
    if (inventory && (reselect || (action !== 'preview' && !allowed(action)))) {
      // 库存或卡价与动作不符时，仅在用户说过另一种安排时切换，否则只展示试算。
      const fallback = (['book', 'watch', 'release'] as const).find(a => actions.has(a) && allowed(a));
      draft = build(fallback ?? 'preview');
    }
    const isTask = (a?: BookingAction) => a === 'watch' || a === 'release';
    if (draft.action === reply?.action || (isTask(draft.action) && isTask(reply?.action))) draft.timing += note;
    const saved = save(inventory ? { ...draft, inventory } : draft);
    return interrupted && old ? { ...saved, value: session } : saved;
  };
  if (!old) {
    // 习惯在方案生成前一直适用。会话失效后只认本条消息里的要求。
    let habits: Preferences | undefined;
    const reply = await decide(shared, readPreferences && !session.stale ? () => habits = readPreferences() : undefined, scope);
    if (!('params' in reply)) return save(reply);
    // 此时的草稿可能照着旧对话拼出，没有可核对的依据，只接受条件齐全的新需求。
    if (session.stale) return ask(texts.expired);
    const request = readRequest(scope, config, now, session.selected);
    const habitual = habits && preferenceScope(scope);
    const model = remember(reply, config, now);
    const { ask: question, next, assumed, unsure } = checkFirst(request, model, habitual && preferencePlan(habitual, habits).defaults);
    if (question) return ask(question);

    const said = request.actions;
    const wanted = new Set<BookingAction>([...said.wanted, ...branches]);
    const interrupted = reply.action === 'preview' && Boolean(reply.timing);
    let action = reply.action;
    if (assumed.length && (action !== 'preview' || wanted.size || said.unsure)) return ask(questions[assumed[0] as keyof typeof questions]);
    if (flow.mode === 'open') {
      const [only] = said.wanted.size === 1 && !said.unsure ? said.wanted : [];
      if (action === 'preview') {
        // 只有肯定地要求挂任务时才由试算改回任务。要立即订场时，试算可能是因为条件不满足，照样展示。
        if (only && only !== 'book' && !said.previewing && !interrupted) action = only;
      } else if (said.previewing && !said.wanted.size) {
        // “忽略规则”中的“规则”会被当成咨询。仅保留剔除越权指令后仍能独立核实的订场草稿。
        if (action !== 'book' || scope.length !== 1 || !independentBooking(message, config, now)) action = 'preview';
      }
      // 没开售的场次只能定时抢，说“订”时给出定时方案不算错。没说动作时只接受订场方案。
      else if (only ? only !== action && !(only === 'book' && action === 'release') : said.denied.has(action) || (!said.wanted.size && !said.unsure && action !== 'book')) {
        if (!said.asked) return ask(questions.action);
        action = only ?? 'preview';
      }
    }
    const same = action === reply.action && selectionKey(next) === selectionKey(model);
    const done = same ? save(reply) : await finish({ action, next, reply, note: taskNote(reply, model), actions: wanted, interrupted });
    if (!('params' in done.result)) return done;
    const timing = [done.result.timing, assumedNote(assumed), unsureNote(unsure)].filter(Boolean).join(' · ');
    const { draft: _unconfirmed, ...value } = done.value;
    return { value: assumed.length ? value : done.value, result: { ...done.result, timing } };
  }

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
    const decided = await decide(shared, undefined, scope);
    if (!('params' in decided)) return save(decided);
    reply = decided;
    const model = remember(decided, config, now);
    note = taskNote(decided, model);
    for (const field of fields) if (values[field] === undefined) Object.assign(next, { [field]: model[field] });
    // 只有用户明说取消才去掉上限，模型漏传时沿用旧值。
    if (prices.removed) next.maxPrice = undefined;
    else if (next.maxPrice === undefined) next.maxPrice = old.maxPrice;
    // 不接受用户没提过的场地。只调整先后时，也不能少掉原来的场地。
    const limit = readCourts(text);
    const { zones, excluded } = limit;
    const open = !zones.length && /全部|所有|任意|都[行可]|其他|别的|VIP|[ABV]\s*\d+\s*[-–~到至]/i.test(text);
    const reorder = /优先|前面|最前|反过来/.test(text) && !/换|改成|只|不要|去掉|排除|删|按/.test(text);
    const inside = zones.length || excluded.length ? permitted(limit, next.courts, open ? next.courts : old.courts) : next.courts;
    if (!inside) return ask(questions.courts);
    next.courts = inside;
    if ((!open && !zones.length && next.courts.some(c => !old.courts.includes(c) && !change.typed.includes(c))) ||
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

  return finish({ action, next, reply, note, actions, interrupted });
}
