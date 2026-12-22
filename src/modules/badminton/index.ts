import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BusinessModule, Live, Route, Stage } from '../../modules.ts';
import { createApi, type MatrixCourt } from '../../api.ts';
import { agentReply, loadAgentSettings, type AgentReads } from './agent/index.ts';
import type { Topic } from './agent/conversation.ts';
import { loadPreferences } from './agent/preferences.ts';
import { conversationReply, editMaxPrice, statelessReply, type Conversation } from './agent/session.ts';
import { defineWrite, type Claims, type Granted, type Permit } from '../../core/permission.ts';
import { SessionStore, sessionId } from '../../core/session.ts';
import {
  loadConfig,
  loadCredentials,
  saveConfig,
  saveCredentials,
  DATA_DIR,
  type AppConfig,
} from '../../config.ts';
import { cardDiscount, currentAccount, fetchMatrix, paymentNote, pickSelection, submitRefund } from '../../domain.ts';
import { Scheduler, checkExistingOrder, type Task, type TaskInput } from '../../scheduler.ts';
import { LoginExpiredError, MtopClient } from '../../mtop.ts';
import { inventoryReader, orderTransport, type PrefetchRead } from '../../prefetch.ts';
import type { BookingChoice, Plan, Selection } from '../../select.ts';
import type { RequestObservation } from '../../requestObservation.ts';
import { availabilityGrid, cellOf, isBookable } from '../../select.ts';
import { addDays, dateFromMs, defaultWatchUntil, isWeekend, watchAnchorMs, watchCutoffBeforeStartMs, epochOf, formatMs, money, releaseEpoch, todayInTz } from '../../util.ts';

/**
 * 登录态寿命没有测准（已观察到至少 5.5 小时，见 data/token-life*.log），这里的 2 小时只作页面展示用。
 * 挂任务时不再按它预估过期并告警：定时抢场开售前 5 分钟会真实预检，捡漏遇失效会暂停等重新导入。
 */
const TOKEN_ESTIMATE_MINUTES = 120;

type Json = Record<string, unknown>;

let boundAccount: { token: string; key: string } | undefined;

function client(observe?: (event: RequestObservation) => void, sample = false, onOrderSent?: (read: PrefetchRead) => void) {
  const credentials = loadCredentials();
  if (!credentials) throw new Error('还没有登录态，先运行 npm run token');
  const mtop = new MtopClient(credentials, {
    observe,
    transport: onOrderSent ? orderTransport(credentials, onOrderSent) : undefined,
    retryToken: !sample,
    timeoutMs: sample ? 3000 : undefined,
    onRenew: sample ? undefined : (c) => {
      credentials.c = c;
      saveCredentials(credentials);
    },
  });
  const api = createApi(mtop);
  const accountKey = async () => {
    if (boundAccount?.token === credentials.xCentreToken) return boundAccount.key;
    if (sample) throw new Error('账号已变化，停止补采');
    const { mobile } = await api.myInfo();
    if (!mobile) throw new Error('无法确认当前订场账号，请先核对登录态');
    const key = createHash('sha256').update(String(mobile)).digest('hex');
    boundAccount = { token: credentials.xCentreToken, key };
    return key;
  };
  return { api, accountKey, readInventory: onOrderSent ? inventoryReader(credentials, 5000) : undefined };
}

/**
 * 原价 → 储值卡折后价（分）。卡折扣按原价档位分（2026-12-10 实测 12-12/13/16 三天、A/B/V 各区一致：
 * ¥80→52、¥88→77.44、¥125→110、¥130→78、¥180→129.6、¥250→220），所以每个档位只问一次，缓存 1 小时。
 */
const cardPriceCache = new Map<number, { value: number; at: number }>();
const CARD_PRICE_TTL_MS = 60 * 60 * 1000;

async function cardPrices(api: ReturnType<typeof createApi>, config: AppConfig, records: MatrixCourt[], date: string) {
  const out = new Map<number, number>();
  if (!config.cardPay) return out;
  const samples = new Map<number, ReturnType<typeof cellOf>>();
  for (const c of records)
    for (const r of c.rowList) if (isBookable(r) && !samples.has(r.price)) samples.set(r.price, cellOf(c.name, r));
  await Promise.all(
    [...samples].map(async ([price, cell]) => {
      const hit = cardPriceCache.get(price);
      if (hit && Date.now() - hit.at < CARD_PRICE_TTL_MS) return out.set(price, hit.value);
      const r = await cardDiscount(api, config, [cell], date, () => {});
      if (!r) return;
      cardPriceCache.set(price, { value: r.discountedPrice, at: Date.now() });
      out.set(price, r.discountedPrice);
    }),
  );
  return out;
}

/** 把矩阵压成前端好画的表格 */
function grid(records: MatrixCourt[], courts?: string[], cardPrice = new Map<number, number>()) {
  const view = availabilityGrid(records, courts);
  const rows = records.flatMap((c) => c.rowList);
  return {
    columns: view.columns,
    rows: view.rows.map((row) => ({
      court: row.court,
      cells: row.cells.map((cell) =>
        cell === null
          ? null
          : {
              bookable: cell.bookable,
              onSale: cell.onSale,
              ...(cell.onSale ? {} : { inventory: cell.inventory, locked: cell.locked }),
              price: cell.price,
              cardPrice: cell.bookable ? (cardPrice.get(cell.price) ?? null) : null,
              startTime: cell.startTime,
              endTime: cell.endTime,
              label: cell.bookable ? money(cell.price) : cell.onSale ? '已订' : '未开售',
            },
      ),
    })),
    summary: {
      courts: records.length,
      cells: rows.length,
      bookable: rows.filter(isBookable).length,
      onSale: rows.some((r) => r.inSell === 'AVALIABLE_FOR_SALE'),
    },
  };
}

/** 接口参数限幅：非数字用默认值，超出范围截到边界 */
function bounded(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value ?? fallback);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/** 写接口的标识、日期等只接受字符串，数组和对象不能转换成看似合法的值。没填时返回 undefined。 */
function text(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(name + ' 必须是字符串');
  return value;
}

function bookingDate(value: unknown): string {
  const date = text(value, 'date') ?? '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || addDays(date, 0) !== date) {
    throw new Error('日期无效');
  }
  return date;
}

/** 每一项是可独立成交的一张订单。窗口、场地并集仅供查库存和检查本人订单。 */
function orderedPlan(body: Json): Plan {
  if (!Array.isArray(body.choices) || !body.choices.length || !body.replaceId || body.mode === 'watch' ||
      !isWeekend(bookingDate(body.date)) ||
      ['windows','window','courts','courtsNeeded','zoneFirst','allowSingleFallback'].some(k => body[k] !== undefined)) {
    throw new Error('指定组合仅用于替换周末定时任务，不能同时提供其他选场规则');
  }
  const choices: BookingChoice[] = [];
  const seen = new Set<string>();
  for (const item of body.choices) {
    const { window, courts } = item ?? {};
    if (!Array.isArray(window) || window.length !== 2 ||
        !window.every(t => typeof t === 'string' && /^1[02468]:00$/.test(t)) ||
        !Array.isArray(courts) || ![1, 2].includes(courts.length) ||
        courts.some(c => typeof c !== 'string' || !/^[BA][2-7]$/.test(c)) || new Set(courts).size !== courts.length) {
      throw new Error('请核对每组的场地、起止时刻和块数');
    }
    const hours = Number(window[1].slice(0, 2)) - Number(window[0].slice(0, 2));
    const key = window.join('-') + '/' + [...courts].sort().join('/');
    if (seen.has(key) || (hours !== 2 && !(hours === 4 && courts.length === 1))) {
      throw new Error('不接受重复组合或超过四个场地小时的订单');
    }
    seen.add(key);
    choices.push({ window: [window[0], window[1]], courts: [...courts] });
  }
  const windows = [...new Map(choices.map(c => [c.window.join('-'), c.window])).values()];
  const courts = [...new Set(choices.flatMap(c => c.courts))];
  return { choices, courts, windows, courtsNeeded: Math.max(...choices.map(c => c.courts.length)), zoneFirst: true };
}

/** 建单授权只认本次请求写明的范围和上限，日期另由 bookingDate() 检查。默认计划和系统上限只供试算和只探路的任务使用。 */
function assertExplicit({ choices, windows, window, courts, courtsNeeded, maxPrice }: Json): void {
  const items = { 时段: choices ?? windows ?? window, 场地: choices ?? courts, 块数: choices ?? courtsNeeded, 原价上限: maxPrice };
  const missing = Object.entries(items).filter(([, value]) => value === undefined || value === null).map(([name]) => name);
  if (missing.length) throw new Error(`确认建单须写明本次的${missing.join('、')}，不使用默认配置`);
}

function planFromBody(body: Json, config: AppConfig, task = false): Plan {
  if (body.confirm === true) assertExplicit(body);
  if (body.choices !== undefined) {
    if (!task) throw new Error('指定组合仅用于定时任务');
    return orderedPlan(body);
  }
  if (body.windows !== undefined && body.window !== undefined) throw new Error('不能同时提交单时段和多时段');
  const windows = body.windows === undefined ? [body.window ?? config.plan.windows[0]] : body.windows;
  if (!Array.isArray(windows) || !windows.length) throw new Error('缺少有效时段');
  for (const w of windows) {
    if (!Array.isArray(w) || w.length !== 2 || w[0] >= w[1] ||
        !w.every(t => typeof t === 'string' && /^([01]\d|2[0-3]):00$/.test(t))) {
      throw new Error('时间窗口必须为正向整点时段');
    }
  }
  if (new Set(windows.map(w => w.join('-'))).size !== windows.length) throw new Error('时段重复');
  const courts = body.courts ?? config.plan.courts;
  const courtsNeeded = body.courtsNeeded ?? config.plan.courtsNeeded;
  if (!Array.isArray(courts) || !courts.length || courts.some(c => typeof c !== 'string' || !c.trim()) ||
      new Set(courts).size !== courts.length || typeof courtsNeeded !== 'number' ||
      !Number.isSafeInteger(courtsNeeded) || courtsNeeded < 1 || courtsNeeded > courts.length) {
    throw new Error('请核对场地列表和所需块数，场地不能重复');
  }
  if (body.zoneFirst !== undefined && typeof body.zoneFirst !== 'boolean') throw new Error('选场偏好无效');
  if (body.allowSingleFallback !== undefined && typeof body.allowSingleFallback !== 'boolean') throw new Error('单场回退选项无效');
  const zoneFirst = body.zoneFirst === true;
  const allowSingleFallback = body.allowSingleFallback === true;
  if (allowSingleFallback && (!task || !zoneFirst || courtsNeeded !== 2)) {
    throw new Error('单场回退仅适用于周末优先两块的预约任务');
  }
  if (zoneFirst) {
    const allowed = ['14:00-16:00', '10:00-12:00', '12:00-14:00', '16:00-18:00'];
    if ((!allowSingleFallback && courtsNeeded !== 1) || !isWeekend(bookingDate(body.date)) ||
        courts.some(c => !/^[BA][2-7]$/.test(c)) || windows.some(w => !allowed.includes(w.join('-')))) {
      throw new Error('周末模式仅支持白天四个时段和 B2–B7、A2–A7，可选单场或两块优先');
    }
    windows.sort((a, b) => allowed.indexOf(a.join('-')) - allowed.indexOf(b.join('-')));
    courts.sort((a, b) => b.localeCompare(a));
  } else if (windows.length > 1 && body.mode !== 'watch') {
    throw new Error('定时多时段请明确使用周末模式');
  }
  return { windows: windows as Plan['windows'], courts, courtsNeeded, zoneFirst, allowSingleFallback };
}

function cents(value: unknown, ceiling: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(ceiling)) throw new Error('金额格式错误');
  const n = Math.round(value * 100);
  if (!Number.isSafeInteger(n) || n <= 0 || n / 100 !== value || n > ceiling) throw new Error('金额无效或超过上限');
  return n;
}

/**
 * 一次提交可以同意的三件事，互不代替。order 是建单，限额为整单原价上限。card 是自动扣卡，限额为实际扣款上限。
 * fullPrice 是没有合格卡价时仍按原价建单，留待用户付款。限额均以分计。
 */
const bookingRules = {
  order: { limit: true, denied: '未确认建单' },
  card: { needs: 'order', limit: true, within: 'order', denied: '储值卡支付未启用或未确认建单' },
  fullPrice: { denied: '未选择可用的付款方式' },
} as const;
type BookingRules = typeof bookingRules;

/** 授权只从授权单取得，不能随任务内容一起传入。maxPrice 是选场用的原价上限，只探路的任务也需要。 */
type TaskDetails = Omit<TaskInput, 'confirm' | 'cardPay' | 'maxCardPayment' | 'allowFullPrice'>;

function authorizedTask(details: TaskDetails, { order, card, fullPrice }: Granted<BookingRules>): TaskInput {
  return {
    ...details, confirm: order !== undefined, maxPrice: order ?? details.maxPrice,
    cardPay: card !== undefined, maxCardPayment: card, allowFullPrice: fullPrice === true,
  };
}

/** 把用户本次勾选和填写的内容换成一次性授权。缺少或矛盾时在查场和建单之前拒绝。 */
async function bookingOptions(
  body: Json, config: AppConfig, getAccount: () => Promise<string>,
  operation: { authorize: (claims: Claims<BookingRules>) => Permit<BookingRules> },
) {
  for (const key of ['confirm', 'fast', 'cardPay', 'allowFullPrice', 'ignoreDiscounts']) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') throw new Error(key + ' 必须是布尔值');
  }
  const cardPay = body.cardPay === true;
  const maxPrice = cents(body.maxPrice === undefined ? config.maxPrice / 100 : body.maxPrice, config.maxPrice);
  if (cardPay && config.cardPay !== true) throw new Error(bookingRules.card.denied);
  if (!cardPay && body.allowFullPrice === false) throw new Error(bookingRules.fullPrice.denied);
  const permit = operation.authorize({
    order: body.confirm === true && maxPrice,
    card: cardPay && (() => cents(body.maxCardPayment, maxPrice)),
    fullPrice: !cardPay || body.allowFullPrice === true,
  });
  return { permit, maxPrice, accountKey: permit.granted.order ? await getAccount() : undefined };
}

function visibleTask({ accountKey, mobile, ...visible }: Task) {
  return visible;
}

function tailWatch(): string[] {
  const file = path.join(DATA_DIR, 'token-life.log');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').slice(-6);
}

/** 当前登录态对应的账号；按凭证缓存，换 token 后才重新查 */
let accountCache: { key: string; account?: string } | null = null;
async function accountOfCredentials(): Promise<string | undefined> {
  const credentials = loadCredentials();
  if (!credentials) return undefined;
  const key = credentials.xCentreToken;
  if (accountCache?.key !== key || !accountCache.account) {
    accountCache = { key, account: await currentAccount(client().api) };
  }
  return accountCache.account;
}

function readOrderLog(): Json[] {
  const file = path.join(DATA_DIR, 'orders.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Json)
    .reverse()
    .slice(0, 20);
}

/** 正在处理的会话请求。written 在处理结束后给出：结果是否已经写入会话。 */
type Running = { stop: () => void; written: Promise<boolean> };

/** 中断后不再发起查询。已经发出的只读查询无法撤回，但不再等它返回。 */
function abortable<T>(signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
  if (!signal) return read();
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    read().then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

async function reply(sessions: SessionStore<Conversation>, running: Map<string, Set<Running>>, messages: unknown, sessionId?: string, live?: Live) {
  const stop = new AbortController();
  const signal = live ? AbortSignal.any([live.signal, stop.signal]) : stop.signal;
  const progress = (stage: Stage) => { if (!signal?.aborted) live?.progress?.(stage); };
  const onDelta = live?.delta && ((text: string) => { if (!signal?.aborted) live.delta!(text); });
  const config = loadConfig();
  let api: ReturnType<typeof createApi> | undefined;
  const readApi = () => api ??= client().api;
  const { stadiumId, release, maxPrice } = config;
  const agentConfig = { stadiumId, release, maxPrice };
  const reads: AgentReads = {
    matrix: date => abortable(signal, async () => {
      progress('inventory');
      return fetchMatrix(readApi(), config, date);
    }),
    quote: (date, cells) => abortable(signal, async () => {
      progress('quote');
      return (await cardDiscount(readApi(), config, cells, date, () => {}))?.discountedPrice ?? null;
    }),
  };
  const send: typeof fetch = (url, init) => {
    progress('model');
    return fetch(url, init);
  };
  const decide = (messages: unknown, topic?: Topic | null) => (reads: AgentReads, readPreferences?: typeof loadPreferences) =>
    agentReply(loadAgentSettings(), agentConfig, messages, { reads, readPreferences, send, topic, signal, onDelta });
  const options = { reads, readPreferences: () => loadPreferences() };
  if (!sessionId) return statelessReply(messages, agentConfig, options, decide(messages));

  const done = sessions.run(sessionId, previous => conversationReply(previous, messages, agentConfig, options, decide), signal);
  const run: Running = { stop: () => stop.abort(new DOMException('已停止。', 'AbortError')), written: done.then(() => true, () => false) };
  const pending = running.get(sessionId) ?? new Set<Running>();
  pending.add(run);
  running.set(sessionId, pending);
  try {
    const result = await done;
    if ('error' in result) throw result.error;
    return result.reply;
  } finally {
    pending.delete(run);
    if (!pending.size) running.delete(sessionId);
  }
}

export function createBadmintonModule(): BusinessModule {
  const sessions = new SessionStore<Conversation>();
  const running = new Map<string, Set<Running>>();
  const scheduler = new Scheduler({
    getApi: (observe, sample, onOrderSent) => ({ ...client(observe, sample, onOrderSent), config: loadConfig() }),
    replayDir: path.join(DATA_DIR, 'replays'),
    onEvent: (line) => console.log(`[task] ${line}`),
  });

  // 以下写操作只由页面提交的请求触发，每次提交单独授权，用过即失效。助手的工具里没有对应入口。
  const bookNow = defineWrite({
    name: '立即建单',
    rules: { ...bookingRules, order: { ...bookingRules.order, required: true } },
    run: ({ details, selection, api, config, ignoreDiscounts }: {
      details: TaskDetails; selection: Selection; api: ReturnType<typeof createApi>; config: AppConfig; ignoreDiscounts: boolean;
    }, granted) => scheduler.bookNow(authorizedTask(details, granted), selection, api, config, ignoreDiscounts),
  });
  /** 没有 order 授权时只探路，命中后不建单。 */
  const saveTask = defineWrite({
    name: '挂任务',
    rules: bookingRules,
    run: ({ details, replaceId }: { details: TaskDetails; replaceId?: string }, granted) => {
      const input = authorizedTask(details, granted);
      return replaceId === undefined ? scheduler.create(input) : scheduler.upgradeWaiting(replaceId, input);
    },
  });
  const cancelTask = defineWrite({
    name: '取消任务',
    rules: { task: { required: true, denied: '没有这个任务' } },
    run: (id: string) => scheduler.cancel(id),
  });
  const removeTask = defineWrite({
    name: '移除任务',
    rules: {
      task: { required: true, denied: '没有这个任务' },
      /** 用户确认已到小程序核对过订单。只有结果未知的任务需要，由调度器按当前状态判断。 */
      verified: { denied: 'verified 必须是布尔值' },
    },
    run: (id: string, { verified }) => scheduler.remove(id, verified === true),
  });
  type OrderTarget = { api: ReturnType<typeof createApi>; id: string };
  // 关闭未付订单和退款分别授权。写入前按实时状态复查，与用户确认的不一致就停下，不换成另一种动作。
  const closeOrder = defineWrite({
    name: '取消未付订单',
    rules: { order: { required: true, denied: '缺 orderId' } },
    run: async ({ api, id, legacy }: OrderTarget & { legacy: boolean }) => {
      const { order } = await api.orderById(id);
      if (order.status === 'PAID') {
        throw new Error(legacy ? '订单已支付，未申请退款。请刷新页面，重新核对可退金额后再提交' : '订单已支付，与刚才确认的不同。未取消也未退款，请重新核对');
      }
      if (order.status !== 'UNPAID') throw new Error(`订单状态 ${order.status}，无法取消`);
      const ok = await api.closeOrder(id);
      if (!ok) throw new Error('取消失败');
      scheduler.observeOrder({ orderId: id, status: 'CLOSED' });
      return { action: 'closed', message: `已取消未支付订单 ${id}，场次已释放` };
    },
  });
  const refundOrder = defineWrite({
    name: '退款',
    rules: { order: { required: true, denied: '缺 orderId' }, refund: { required: true, denied: '未确认退款' } },
    run: async ({ api, id, refundItems }: OrderTarget & { refundItems: { subOrderId: string; refundMoney: number }[] }) => {
      const { order } = await api.orderById(id);
      if (order.status === 'UNPAID') throw new Error('订单还没支付，与刚才确认的不同。未取消也未退款，请重新核对');
      if (order.status !== 'PAID') throw new Error(`订单状态 ${order.status}，无法取消`);

      const preview = await api.refundMoneyByBooking(id);
      const refundable = preview.filter((p) => p.refundStatus === 'NONE');
      if (!refundable.length) throw new Error('没有可退的子订单');
      const results = await submitRefund(api, id, refundable, refundItems);
      return {
        action: 'refunded',
        message: results
          .map((r) => `退款已受理 ${r.refundId}：${money(r.amount)}${r.status === 'PROCESSING' ? '，处理中' : '，平台返回成功'}`)
          .join('；'),
        refunds: results,
      };
    },
  });

  const routes: Record<string, Route> = {
    // 只更新待确认草稿的原价上限，不建单、不改任务，也不接收授权。
    'POST /api/agent/max-price': async ({ session, maxPrice }) => {
      const id = sessionId(session as string);
      if (!id) throw new Error('会话标识无效，请新建对话。');
      return sessions.run(id, async previous => ({
        value: { ...previous, booking: editMaxPrice(previous?.booking, maxPrice, loadConfig()) }, result: { maxPrice },
      }));
    },

    /**
     * 停止正在处理的对话，不影响建单和任务。stopped 为 true 表示会话没有写入，页面可以恢复原方案。
     * 为 false 表示已经处理完，结果会照常发出。以实际是否写入为准，不会出现两边各认一份草稿。
     */
    'POST /api/agent/stop': async ({ session }) => {
      const id = sessionId(session as string);
      if (!id) throw new Error('会话标识无效，请新建对话。');
      // 先停止这一刻执行中和排队的所有请求，再确认有没有任何一轮写入会话。
      const pending = [...(running.get(id) ?? [])];
      for (const run of pending) run.stop();
      const written = await Promise.all(pending.map(run => run.written));
      return { stopped: pending.length > 0 && !written.some(Boolean) };
    },

    'GET /api/state': async () => {
      const config = loadConfig();
      const credentials = loadCredentials();
      const { api } = client();
      const [stadium, days] = await Promise.all([
        api.stadiumDetail(config.stadiumId),
        api.dailySummary(config.stadiumId),
      ]);
      return {
        stadium,
        config: { ...config, serverChanKey: undefined },
        credentials: credentials
          ? (() => {
              const refreshed = credentials.updatedAt ? Date.parse(credentials.updatedAt) : null;
              return {
                updatedAt: credentials.updatedAt,
                source: credentials.source,
                ageMinutes: refreshed ? Math.round((Date.now() - refreshed) / 60000) : null,
                estimateMinutes: TOKEN_ESTIMATE_MINUTES,
              };
            })()
          : null,
        days: days.map((d) => ({
          date: dateFromMs(d.date, config.release.tzOffset),
          canReserve: d.canReserve,
          usableNum: d.usableNum,
          minPrice: d.minPrice?.discountedPrice ?? null,
          earliest: d.earliestPiece
            ? `${d.earliestPiece.startTime}-${d.earliestPiece.endTime}`
            : null,
        })),
        today: todayInTz(config.release.tzOffset),
        watch: tailWatch(),
      };
    },

    'GET /api/matrix': async (_body, url) => {
      const config = loadConfig();
      const { api } = client();
      const date = url.searchParams.get('date') ?? addDays(todayInTz(), 2);
      const records = await fetchMatrix(api, config, date);
      return { date, ...grid(records, undefined, await cardPrices(api, config, records, date)) };
    },

    'POST /api/preview': async (body) => {
      const config = loadConfig();
      const { api } = client();
      const date = String(body.date);
      const plan = planFromBody(body, config);
      const records = await fetchMatrix(api, config, date);
      const selection = pickSelection(records, plan);
      if (!selection) {
        const anySale = records.some((c) => c.rowList.some((r) => r.inSell === 'AVALIABLE_FOR_SALE'));
        throw new Error(
          anySale
            ? `${plan.windows[0].join('-')} 凑不够 ${plan.courtsNeeded} 块场`
            : `${date} 还没开售`,
        );
      }
      return {
        selection: {
          window: selection.window,
          totalPrice: selection.totalPrice,
          hours: selection.hours,
          cells: selection.plans.flatMap((p) =>
            p.cells.map((c) => ({
              court: c.court,
              startTime: c.startTime,
              endTime: c.endTime,
              price: c.price,
              reserveId: c.reserveId,
            })),
          ),
        },
      };
    },

    'POST /api/book': async (body) => {
      if (body.confirm !== true) throw new Error(bookingRules.order.denied);
      const config = loadConfig();
      const date = bookingDate(body.date);
      const plan = planFromBody(body, config);
      const mobile = (text(body.mobile, 'mobile') ?? config.contactMobile ?? '').trim();
      if (!/^1[3-9]\d{9}$/.test(mobile)) throw new Error('手机号格式不对');
      const { api, accountKey } = client();
      const { permit, ...scope } = await bookingOptions(body, config, accountKey, bookNow);
      const records = await fetchMatrix(api, config, date);
      checkExistingOrder(records, plan);
      const selection = pickSelection(records, plan);
      if (!selection) throw new Error('没凑够想要的场次');
      const placed = await bookNow.execute(permit, {
        details: { date, plan, mobile, ...scope, releaseAt: Date.now(), releaseText: '立即预约' },
        selection, api, config, ignoreDiscounts: body.ignoreDiscounts === true,
      });

      return {
        order: placed.order,
        cancelAt: placed.cancelAt,
        cancelAtText: formatMs(placed.cancelAt, config.release.tzOffset),
        cardPay: placed.cardPay,
        paymentUnknown: Boolean(placed.persistenceError || placed.cardPay?.unknown),
        paymentNote: paymentNote(placed, formatMs(placed.cancelAt, config.release.tzOffset)),
      };
    },

    'POST /api/cancel': async (body) => {
      const { api } = client();
      const id = text(body.orderId, 'orderId') ?? '';
      const { action, subOrderIds, refundMoney } = body;
      if (action === 'refund') {
        if (!Array.isArray(subOrderIds) || !subOrderIds.length || subOrderIds.some(x => typeof x !== 'string') ||
            new Set(subOrderIds).size !== subOrderIds.length || typeof refundMoney !== 'number') {
          throw new Error('缺少核对过的退款场次或金额，请重新核对');
        }
        // 旧版单笔请求的总额就是该笔金额。多笔不能从总额推算每一笔。
        const refundItems = body.refundItems === undefined && subOrderIds.length === 1
          ? [{ subOrderId: subOrderIds[0], refundMoney }] : body.refundItems;
        const ids = new Set(subOrderIds);
        if (!Array.isArray(refundItems) || refundItems.length !== ids.size ||
            refundItems.some(i => !ids.delete(i?.subOrderId) || !Number.isSafeInteger(i.refundMoney) || i.refundMoney < 0) ||
            refundItems.reduce((sum, i) => sum + i.refundMoney, 0) !== refundMoney) {
          throw new Error('缺少或不匹配的逐笔退款金额，请刷新页面重新核对');
        }
        return refundOrder.execute(refundOrder.authorize({ order: id !== '', refund: true }), { api, id, refundItems });
      }
      // 旧页面只传 orderId，没有说明确认的是哪种动作，因此只能关闭未付订单。
      if ((action !== undefined && action !== 'close') || subOrderIds !== undefined || refundMoney !== undefined || body.refundItems !== undefined) {
        throw new Error('取消方式与核对内容不符，请重新核对');
      }
      return closeOrder.execute(closeOrder.authorize({ order: id !== '' }), { api, id, legacy: action === undefined });
    },

    /** 只读：退款前给页面看实时状态和每个子订单能退多少，不发起退款 */
    'GET /api/refund/preview': async (_body, url) => {
      const { api } = client();
      const id = url.searchParams.get('id') ?? '';
      if (!id) throw new Error('缺 orderId');
      const { order } = await api.orderById(id);
      scheduler.observeOrder(order);
      const items = order.status === 'PAID' ? await api.refundMoneyByBooking(id) : [];
      return { order, items };
    },

    'GET /api/order': async (_body, url) => {
      const { api } = client();
      const id = url.searchParams.get('id') ?? '';
      if (!id) throw new Error('缺 orderId');
      const result = await api.orderById(id);
      scheduler.observeOrder(result.order);
      return result;
    },

    'GET /api/orders': async () => ({ account: await accountOfCredentials(), orders: readOrderLog() }),

    'GET /api/tasks': async () => {
      const config = loadConfig();
      return {
        now: Date.now(),
        tzOffset: config.release.tzOffset,
        tasks: scheduler.view().map(visibleTask),
      };
    },

    'POST /api/task': async (body) => {
      const config = loadConfig();
      const date = bookingDate(body.date);
      if (body.mode !== undefined && body.mode !== 'watch' && body.mode !== 'release') throw new Error('任务模式不正确');
      const plan = planFromBody(body, config, true);
      if (body.replaceId !== undefined && (typeof body.replaceId !== 'string' || !body.replaceId ||
          (!plan.allowSingleFallback && !plan.choices) || body.mode === 'watch')) throw new Error('只能调整等待中的周末定时任务');
      if (!plan.courts.length) throw new Error('场地列表为空');
      const mobile = (text(body.mobile, 'mobile') ?? config.contactMobile ?? '').trim();
      if (!/^1[3-9]\d{9}$/.test(mobile)) throw new Error('手机号格式不对');
      const { permit, ...scope } = await bookingOptions(body, config, () => client().accountKey(), saveTask);

      // 捡漏：创建后立即低频轮询到截止时刻；daysBefore/at/fast 不适用
      if (body.mode === 'watch') {
        // 截止可以是 YYYY-MM-DDTHH:mm（可早于目标日期，如捡周六的场盯到周五晚），也兼容只给 HH:mm（目标日期当天）；
        // 缺省 = 每个窗口各自停在自己的截止线（工作日：时段开场的全额退款线前 10 分钟；周六日：时段最后 1 小时的全额退款线）；多窗口独立计算，已过线的窗口不再参与
        const starts = plan.windows.map(([start]) => epochOf(date, start, config.release.tzOffset));
        const untilText = text(body.until, 'until') || null;
        let until: number;
        let cutoffBeforeStartMs: number | undefined;
        let cutoffFromLastHour: boolean | undefined;
        if (untilText === null) {
          const fromLastHour = isWeekend(date);
          const cutoffMs = watchCutoffBeforeStartMs(date);
          const lines = plan.windows.map(([, end], i) =>
            plan.windows.length === 1
              ? defaultWatchUntil(watchAnchorMs(starts[i], epochOf(date, end, config.release.tzOffset), fromLastHour), cutoffMs, starts[i])
              : watchAnchorMs(starts[i], epochOf(date, end, config.release.tzOffset), fromLastHour) - cutoffMs,
          );
          const allBeforeLine = lines.every((line, i) => line < starts[i]);
          until = Math.max(...lines);
          if (allBeforeLine) {
            cutoffBeforeStartMs = cutoffMs;
            cutoffFromLastHour = fromLastHour || undefined;
          }
        } else if (/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(untilText)) {
          until = epochOf(untilText.slice(0, 10), untilText.slice(11), config.release.tzOffset);
        } else if (/^([01]\d|2[0-3]):[0-5]\d$/.test(untilText)) {
          until = epochOf(date, untilText, config.release.tzOffset);
        } else {
          throw new Error('截止时间格式应为 YYYY-MM-DDTHH:mm');
        }
        if (!Number.isFinite(until) || until <= Date.now()) throw new Error('截止时刻必须晚于当前时间');
        const task = saveTask.execute(permit, { details: {
          mode: 'watch',
          until,
          cutoffBeforeStartMs,
          cutoffFromLastHour,
          date,
          plan,
          mobile,
          releaseAt: Date.now(),
          releaseText: cutoffBeforeStartMs
            ? `各时段捡到${cutoffFromLastHour ? '最后 1 小时的' : ''}全额退款线${cutoffBeforeStartMs > 24 * 3600_000 ? `前 ${Math.round((cutoffBeforeStartMs - 24 * 3600_000) / 60_000)} 分钟` : ''}（最晚 ${formatMs(until, config.release.tzOffset).slice(5, 16)}）`
            : `捡漏至 ${formatMs(until, config.release.tzOffset).slice(5, 16)}`,
          ...scope,
          intervalMs: bounded(body.intervalMs, 10_000, 3000, 60_000),
        } });
        return { task: visibleTask(task) };
      }

      const daysBefore = body.daysBefore ?? config.release.daysBefore;
      const at = text(body.at, 'at') ?? config.release.time;
      if (typeof daysBefore !== 'number' || !Number.isSafeInteger(daysBefore) || daysBefore < 0 || daysBefore > 14 ||
          !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(at)) throw new Error('开售时间无效');
      const releaseAt = releaseEpoch(date, daysBefore, at, config.release.tzOffset);
      const snipeMarginMs = body.snipeMarginMs;
      if (snipeMarginMs !== undefined && (typeof snipeMarginMs !== 'number' || !Number.isSafeInteger(snipeMarginMs) ||
          Math.abs(snipeMarginMs) > 1000)) throw new Error('首发提前量应为 -1000 到 1000 之间的整数毫秒');

      const details = {
        date,
        plan,
        mobile,
        releaseAt,
        releaseText: `${formatMs(releaseAt, config.release.tzOffset)}（${at.slice(0, 5)}，提前 ${daysBefore} 天）`,
        ...scope,
        fast: body.fast === true,
        snipeMarginMs: snipeMarginMs as number | undefined,
        timeoutMs: bounded(body.timeoutSeconds, 120, 10, 600) * 1000,
        intervalMs: bounded(body.intervalMs, 300, 300, 5000),
      };
      const task = saveTask.execute(permit, { details, replaceId: body.replaceId as string | undefined });
      return { task: visibleTask(task) };
    },

    'POST /api/task/cancel': async (body) => {
      const id = text(body.id, 'id') ?? '';
      const task = cancelTask.execute(cancelTask.authorize({ task: id !== '' }), id);
      return { task: visibleTask(task) };
    },

    'POST /api/task/remove': async (body) => {
      const id = text(body.id, 'id') ?? '';
      removeTask.execute(removeTask.authorize({ task: id !== '', verified: (body.verified ?? false) as boolean }), id);
      return { ok: true };
    },

    'POST /api/config': async (body) => {
      const config = loadConfig();
      const next: AppConfig = {
        ...config,
        contactMobile: (text(body.contactMobile, 'contactMobile') ?? config.contactMobile).trim(),
        plan: {
          windows: (body.windows as [string, string][] | undefined) ?? config.plan.windows,
          courts: (body.courts as string[] | undefined) ?? config.plan.courts,
          courtsNeeded: Number(body.courtsNeeded ?? config.plan.courtsNeeded),
        },
        release: {
          daysBefore: Number(body.daysBefore ?? config.release.daysBefore),
          time: text(body.time, 'time') ?? config.release.time,
          tzOffset: config.release.tzOffset,
        },
      };
      saveConfig(next);
      return { ok: true, config: { ...next, serverChanKey: undefined } };
    },
  };

  return {
    id: 'badminton',
    name: '订场助手',
    page: '/',
    assets: ['/index.html', '/style.css', '/app.js', '/tasks.js', '/stream.js', '/agent.js', '/module-nav.js'],
    reply: (messages, sessionId, live) => reply(sessions, running, messages, sessionId, live),
    routes,
    errorStatus: error => error instanceof LoginExpiredError ? 401 : 400,
  };
}
