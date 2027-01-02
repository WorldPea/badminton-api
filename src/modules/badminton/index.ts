import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { BusinessModule, Live, Route, Stage, WebSession } from '../../modules.ts';
import { createApi, type MatrixCourt } from '../../api.ts';
import { createBookingAssistant } from './agent/assistant.ts';
import { loadAgentSettings, type AgentReads } from './agent/index.ts';
import { currentText } from './agent/planner.ts';
import { createEpisodeHistory, episodeCommand } from './agent/episodeHistory.ts';
import { createEpisodeStore } from './agent/episodeStore.ts';
import { preferenceCommand, temporaryPart } from './agent/preferenceCommand.ts';
import { createPreferenceManager, hasPreferences, preferenceKey, readPreferences } from './agent/preferenceStore.ts';
import type { SessionScope } from './agent/types.ts';
import { defineWrite } from '../../core/permission.ts';
import { redact } from '../../core/diagnostics.ts';
import {
  authorizedTask, bookingDate, bookingOptions, bookingRules, bookingTarget, configFromBody, planFromBody, taskDetails, text,
  type TaskDetails,
} from './bookingRequest.ts';
import { sessionId } from '../../core/session.ts';
import {
  LOGIN_WARNING_MINUTES,
  loadConfig,
  loadCredentials,
  loginAgeMinutes,
  renewGateway,
  saveConfig,
  DATA_DIR,
  type AppConfig,
} from '../../config.ts';
import {
  bookingAccountKey, cardDiscount, currentAccount, fetchMatrix, paymentNote, pickSelection,
  queryVerifiedOrder, RefundUnconfirmedError, submitRefund,
} from '../../domain.ts';
import { acquireExecution } from '../../executionOwner.ts';
import { Scheduler, checkExistingOrder, emptyInventory, episodeFailure, type Task } from '../../scheduler.ts';
import { LoginExpiredError, MtopClient } from '../../mtop.ts';
import { inventoryReader, orderTransport, type PrefetchRead } from '../../prefetch.ts';
import type { Selection } from '../../select.ts';
import type { RequestObservation } from '../../requestObservation.ts';
import { availabilityGrid, cellOf, isBookable } from '../../select.ts';
import { addDays, dateFromMs, formatMs, money, todayInTz } from '../../util.ts';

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
    onRenew: sample ? undefined : renewGateway(credentials),
  });
  const api = createApi(mtop);
  const loginChanged = () => {
    const current = loadCredentials();
    return Boolean(current && current.xCentreToken !== credentials.xCentreToken);
  };
  const accountKey = async (fresh = false) => {
    const cached = boundAccount?.token === credentials.xCentreToken ? boundAccount.key : undefined;
    if (!fresh && cached) return cached;
    if (sample) throw new Error('账号已变化，停止补采');
    const key = await bookingAccountKey(api).catch(error => {
      if (!fresh || error instanceof LoginExpiredError) throw error;
      throw new Error('无法核实订场账号，请检查网络和登录态后再挂任务');
    });
    if (fresh) {
      const current = loadCredentials();
      if (current?.xCentreToken !== credentials.xCentreToken) throw new Error('登录态已变化，请重新核对后再挂任务');
      const expected = current.accountKey ?? credentials.accountKey ?? cached;
      if (expected && key !== expected) throw new Error('当前登录账号与原订场账号不一致，未挂任务');
    }
    boundAccount = { token: credentials.xCentreToken, key };
    return key;
  };
  return { api, accountKey, bound: credentials.accountKey, loginChanged, readInventory: onOrderSent ? inventoryReader(credentials, 5000) : undefined };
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

function visibleTask({ accountKey, mobile, episode, ...visible }: Task) {
  // 只处理返回给页面的副本，保留原任务和查单所需的 orderId。
  if (visible.message) visible.message = redact(visible.message);
  visible.logs = visible.logs.map(log => ({ ...log, text: redact(log?.text) }));
  return visible;
}

function tailWatch(): string[] {
  const file = path.join(DATA_DIR, 'token-life.log');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').slice(-6).map(redact);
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

function agentId(session: unknown, web?: WebSession) {
  const id = sessionId(session as string);
  if (!id) throw new Error('会话标识无效，请新建对话。');
  return web ? createHash('sha256').update(web.id + '/' + id).digest('hex') : id;
}

const expired = '订场账号、场馆或会话已失效，请刷新页面后重新核对。';
const unbound = '无法核实当前订场账号，请先核对登录状态再管理习惯。';
type BookingScope = SessionScope & { page: string; profile?: string };

function agentReads(config: AppConfig, scope: BookingScope, progress: (stage: Stage) => void = () => {}): AgentReads {
  let api: ReturnType<typeof createApi> | undefined;
  const readApi = () => {
    if (!scope.active()) throw new Error(expired);
    return api ??= client().api;
  };
  return {
    matrix: async date => {
      progress('inventory');
      return fetchMatrix(readApi(), config, date);
    },
    quote: async (date, cells) => {
      progress('quote');
      return (await cardDiscount(readApi(), config, cells, date, () => {}))?.discountedPrice ?? null;
    },
  };
}

async function reply(assistant: ReturnType<typeof createBookingAssistant>, config: AppConfig,
  scope: BookingScope, messages: unknown, id?: string, live?: Live) {
  const progress = (stage: Stage) => { if (!live?.signal.aborted) live?.progress?.(stage); };
  const { stadiumId, release, maxPrice } = config;
  const agentConfig = { stadiumId, release, maxPrice };
  const reads = agentReads(config, scope, progress);
  const send: typeof fetch = (url, init) => {
    progress('model');
    return fetch(url, init);
  };
  const result = await assistant.reply(id, loadAgentSettings, agentConfig, messages, {
    reads, scope, readPreferences: () => {
      if (!scope.active() || (live && live.agentScope !== scope.page)) throw new Error(expired);
      return readPreferences(scope.profile);
    }, send, signal: live?.signal, onDelta: live?.delta, choice: live?.choice,
  });
  if (!scope.active()) return { action: 'ask', text: expired };
  return result;
}

export function createBadmintonModule(): BusinessModule {
  const version = process.env.BADMINTON_ASSISTANT === 'legacy' ? 'legacy' : 'plan';
  const assistant = createBookingAssistant(version);
  const preferences = createPreferenceManager();
  const episodes = createEpisodeStore();
  const history = createEpisodeHistory(episodes);
  // 换账号或场馆即换一批会话。只保留本进程随机标记，切回原账号也不能复活旧卡。
  let previousScope: string | undefined;
  let marker: string;
  function scopeMarker(config: AppConfig, credentials: ReturnType<typeof loadCredentials>) {
    const fingerprint = createHash('sha256').update(JSON.stringify([
      config.stadiumId, config.propertyValueId, credentials?.accountKey, credentials?.accountKey ? undefined : credentials?.xCentreToken,
    ])).digest('hex');
    if (previousScope !== fingerprint) {
      previousScope = fingerprint;
      marker = randomUUID();
    }
    return marker;
  }
  function agentScope(config: AppConfig, web?: WebSession): BookingScope {
    const credentials = loadCredentials();
    const key = scopeMarker(config, credentials);
    return {
      key, canRestore: !!credentials?.accountKey,
      page: createHash('sha256').update(key + '/' + (web?.id ?? '')).digest('hex'),
      profile: credentials?.accountKey ? preferenceKey(credentials.accountKey, config) : undefined,
      active: () => (!web || web.active()) && key === scopeMarker(loadConfig(), loadCredentials()),
    };
  }
  function conversationId(session: unknown, scope: SessionScope, web?: WebSession) {
    const id = agentId(session, web);
    return version === 'plan' ? id : createHash('sha256').update(scope.key + '/' + id).digest('hex');
  }
  async function historyContext(session: string, config: AppConfig, scope: BookingScope) {
    if (!scope.profile) throw new Error('无法核实当前订场账号，暂不能使用订场经历。');
    const context = await assistant.getEpisodeContext?.(session, config, scope);
    if (!scope.active()) throw new Error(expired);
    return { session, scope: scope.page, profile: scope.profile, tz: config.release.tzOffset, context };
  }
  // 主页面的手工表单保持原协议。助手卡片在人工授权前核对一次，成功或失败都不得重用。
  async function takeDraft(body: Json, config: AppConfig, web: WebSession | undefined, task: boolean) {
    if (body.agentDraft === undefined) return;
    if (!body.agentDraft || typeof body.agentDraft !== 'object' ||
        Object.keys(body.agentDraft).some(k => k !== 'session' && k !== 'revision')) throw new Error(expired);
    const { session, revision } = body.agentDraft as Json;
    if (!assistant.checkDraft || typeof revision !== 'string') throw new Error(expired);
    const scope = agentScope(config, web);
    const id = agentId(session, web);
    const draft = await assistant.checkDraft(id, config, scope, revision, true);
    preferences.discard(id);
    history.discard(id);
    const { params, action } = draft;
    const fields = ['date', 'courtsNeeded', 'zoneFirst', 'daysBefore', 'at', 'intervalMs', 'until'] as const;
    const maxPrice = params.maxPrice ?? (body.confirm === false ? config.maxPrice / 100 : undefined);
    if ((task ? action !== body.mode : action !== 'book' || body.mode !== undefined) ||
        maxPrice !== body.maxPrice || body.ignoreDiscounts !== undefined || body.snipeMarginMs !== undefined ||
        body.choices !== undefined || !isDeepStrictEqual(body.courts, action === 'book' ? draft.selected : params.courts) ||
        !isDeepStrictEqual(body.window, params.windows ? undefined : params.window) ||
        !isDeepStrictEqual(body.windows, params.windows) ||
        fields.some(name => body[name] !== params[name])) throw new Error('提交条件与当前方案不一致，请重新核对。');
    return (account?: string) => {
      if (!scope.active() || draft.expiresAt <= Date.now() ||
          (scope.canRestore && account && account !== loadCredentials()?.accountKey)) throw new Error(expired);
    };
  }
  let scheduler: Scheduler;
  function prepare() {
    const owner = acquireExecution('server');
    return {
      start() {
        console.log(`[订场助手] ${version}`);
        scheduler = new Scheduler({
          getApi: (observe, sample, onOrderSent) => {
            const { bound, ...source } = client(observe, sample, onOrderSent);
            const config = loadConfig();
            return { ...source, config, episodeProfile: bound ? preferenceKey(bound, config) : undefined };
          },
          recordEpisode: episodes.record,
          replayDir: path.join(DATA_DIR, 'replays'),
          onEvent: (line) => console.log(`[task] ${line}`),
        });
      },
      stop() { scheduler?.stop(); },
      release() { owner.release(scheduler); },
    };
  }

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
  function orderClient() {
    const { api, bound } = client();
    // 查单只纠正同账号同馆已经记录的经历。无法确认归属也不阻断原有查单和售后。
    let profile: string | undefined;
    try { if (bound) profile = preferenceKey(bound, loadConfig()); } catch { /* 不认领旧订单 */ }
    return { api, profile };
  }
  type OrderTarget = ReturnType<typeof orderClient> & { id: string };
  async function queryOrder({ api, profile }: ReturnType<typeof orderClient>, id: string) {
    const at = Date.now();
    const result = await queryVerifiedOrder(api, id);
    scheduler.observeOrder(result.order);
    episodes.observe(profile, result.order, at);
    return result;
  }

  // 关闭未付订单和退款分别授权。写入前按实时状态复查，与用户确认的不一致就停下，不换成另一种动作。
  const closeOrder = defineWrite({
    name: '取消未付订单',
    rules: { order: { required: true, denied: '缺 orderId' } },
    run: async ({ api, profile, id, legacy }: OrderTarget & { legacy: boolean }) => {
      const at = Date.now();
      const { order } = await queryVerifiedOrder(api, id);
      episodes.observe(profile, order, at);
      if (order.status === 'PAID') {
        throw new Error(legacy ? '订单已支付，未申请退款。请刷新页面，重新核对可退金额后再提交' : '订单已支付，与刚才确认的不同。未取消也未退款，请重新核对');
      }
      if (order.status !== 'UNPAID') throw new Error(`订单状态 ${order.status}，无法取消`);
      const ok = await api.closeOrder(id);
      if (!ok) throw new Error('取消失败');
      scheduler.observeOrder({ orderId: id, status: 'CLOSED' });
      episodes.observe(profile, { orderId:id, status:'CLOSED' }, Date.now(), 'closed');
      return { action: 'closed', message: `已取消未支付订单 ${id}，场次已释放` };
    },
  });
  const refundOrder = defineWrite({
    name: '退款',
    rules: { order: { required: true, denied: '缺 orderId' }, refund: { required: true, denied: '未确认退款' } },
    run: async ({ api, profile, id, refundItems }: OrderTarget & { refundItems: { subOrderId: string; refundMoney: number }[] }) => {
      const at = Date.now();
      const { order } = await queryVerifiedOrder(api, id);
      episodes.observe(profile, order, at);
      if (order.status === 'UNPAID') throw new Error('订单还没支付，与刚才确认的不同。未取消也未退款，请重新核对');
      if (order.status !== 'PAID') throw new Error(`订单状态 ${order.status}，无法取消`);

      const preview = await api.refundMoneyByBooking(id);
      const refundable = preview.filter((p) => p.refundStatus === 'NONE');
      if (!refundable.length) throw new Error('没有可退的子订单');
      const results = await submitRefund(api, id, refundable, refundItems).catch(error => {
        if (error instanceof RefundUnconfirmedError) {
          episodes.observe(profile, { orderId:id, status:'PAID', refundStatus:'UNCERTAIN' }, Date.now(), 'refund');
        }
        throw error;
      });
      episodes.observe(profile, { orderId:id, status:'PAID', refundStatus:'PROCESSING' }, Date.now(), 'refund');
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
    'POST /api/agent/episodes': async ({ session, scope: page, ...fields }, _url, web, signal) => {
      const config = loadConfig();
      const scope = agentScope(config, web);
      if (page !== scope.page || !scope.active()) throw new Error(expired);
      const id = conversationId(session, scope, web);
      const ctx = await historyContext(id, config, scope);
      signal?.throwIfAborted();
      if (fields.action === 'view' && Object.keys(fields).length === 1) return history.view(ctx);
      const result = history.request(ctx, fields);
      if (!('reuse' in result)) return result;
      if (!assistant.previewEpisode) throw new Error('当前助手不支持参考经历。');
      preferences.discard(id);
      return assistant.previewEpisode(id, config, scope, result.reuse, agentReads(config, scope), signal);
    },

    'POST /api/agent/preferences': async ({ session, scope: page, ...fields }, _url, web) => {
      const scope = agentScope(loadConfig(), web);
      if (page !== scope.page || !scope.active()) throw new Error(expired);
      if (!scope.profile) throw new Error(unbound);
      const id = conversationId(session, scope, web);
      return preferences.request({ id, profile: scope.profile, scope: scope.page }, fields);
    },

    // 只更新待确认草稿的原价上限，不建单、不改任务，也不接收授权。
    'POST /api/agent/max-price': async ({ session, maxPrice, revision, ...other }, _url, web) => {
      if (Object.keys(other).length || (revision !== undefined && typeof revision !== 'string')) throw new Error('请只修改原价上限。');
      const config = loadConfig();
      const scope = agentScope(config, web);
      await assistant.editMaxPrice(conversationId(session, scope, web), config, maxPrice, scope, revision);
      return { maxPrice };
    },

    'POST /api/agent/session': async ({ action, session, revision, ...other }, _url, web) => {
      if (Object.keys(other).length || (action !== 'check' && revision !== undefined)) throw new Error('会话参数无效。');
      const config = loadConfig();
      const scope = agentScope(config, web);
      const id = conversationId(session, scope, web);
      if (action === 'clear') {
        preferences.discard(id);
        history.discard(id);
        await assistant.clear(id);
        return { cleared: true };
      }
      if (action === 'restore') {
        preferences.discard(id);
        history.discard(id);
        const restored = await assistant.restore?.(id, config, scope);
        return restored && scope.active() ? restored : { expired: true };
      }
      if (action === 'check' && assistant.checkDraft && typeof revision === 'string') {
        await assistant.checkDraft(id, config, scope, revision);
        return { valid: true };
      }
      throw new Error('会话参数无效。');
    },

    /**
     * 停止正在处理的对话，不影响建单和任务。stopped 为 true 表示会话没有写入，页面可以恢复原方案。
     * 为 false 表示已经处理完，结果会照常发出。以实际是否写入为准，不会出现两边各认一份草稿。
     */
    'POST /api/agent/stop': async ({ session }, _url, web) => {
      const id = conversationId(session, agentScope(loadConfig(), web), web);
      return assistant.stop(id);
    },

    'GET /api/state': async (_body, _url, web) => {
      const config = loadConfig();
      const credentials = loadCredentials();
      const scope = agentScope(config, web);
      const { api } = client();
      const [stadium, days] = await Promise.all([
        api.stadiumDetail(config.stadiumId),
        api.dailySummary(config.stadiumId),
      ]);
      if (!scope.active()) throw new Error(expired);
      return {
        stadium,
        agentScope: scope.page,
        config: { ...config, serverChanKey: undefined },
        credentials: credentials ? {
          updatedAt: credentials.updatedAt,
          source: credentials.source,
          ageMinutes: loginAgeMinutes(credentials),
          estimateMinutes: LOGIN_WARNING_MINUTES,
        } : null,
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
        hasPreferences: hasPreferences(scope.profile),
        watch: tailWatch(),
      };
    },

    'GET /api/matrix': async (_body, url) => {
      const config = loadConfig();
      const { api } = client();
      const date = bookingDate(url.searchParams.get('date') ?? addDays(todayInTz(config.release.tzOffset), 2));
      const records = await fetchMatrix(api, config, date);
      return { date, ...grid(records, undefined, await cardPrices(api, config, records, date)) };
    },

    'POST /api/preview': async (body) => {
      const config = loadConfig();
      const { api } = client();
      const date = bookingDate(body.date);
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

    'POST /api/book': async (body, _url, web) => {
      if (body.confirm !== true) throw new Error(bookingRules.order.denied);
      const config = loadConfig();
      const check = await takeDraft(body, config, web, false);
      const { date, plan, mobile } = bookingTarget(body, config);
      const { api, accountKey, bound } = client();
      const tag = episodes.tag(bound ? preferenceKey(bound, config) : undefined, config);
      const { permit, ...scope } = await bookingOptions(body, config, accountKey, bookNow);
      check?.(scope.accountKey);
      const episode = scope.accountKey === bound ? tag : undefined;
      const miss = (reason: ReturnType<typeof episodeFailure>) => {
        if (episode) episodes.record({ tag: episode, at: Date.now(), date, plan, mode: 'immediate', reason });
      };
      const records = await fetchMatrix(api, config, date).catch(error => {
        if (episode) miss(episodeFailure(error));
        throw error;
      });
      try { checkExistingOrder(records, plan); }
      catch (error) {
        if (episode) miss(episodeFailure(error) === 'refused' ? 'already-booked' : 'error');
        throw error;
      }
      const selection = pickSelection(records, plan);
      if (!selection) {
        if (episode) miss(emptyInventory(records, plan));
        throw new Error('没凑够想要的场次');
      }
      check?.(scope.accountKey);
      const placed = await bookNow.execute(permit, {
        details: { date, plan, mobile, ...scope, episode, releaseAt: Date.now(), releaseText: '立即预约' },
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
      const source = orderClient();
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
        return refundOrder.execute(refundOrder.authorize({ order: id !== '', refund: true }), { ...source, id, refundItems });
      }
      // 旧页面只传 orderId，没有说明确认的是哪种动作，因此只能关闭未付订单。
      if ((action !== undefined && action !== 'close') || subOrderIds !== undefined || refundMoney !== undefined || body.refundItems !== undefined) {
        throw new Error('取消方式与核对内容不符，请重新核对');
      }
      return closeOrder.execute(closeOrder.authorize({ order: id !== '' }), { ...source, id, legacy: action === undefined });
    },

    /** 只读：退款前给页面看实时状态和每个子订单能退多少，不发起退款 */
    'GET /api/refund/preview': async (_body, url) => {
      const source = orderClient();
      const id = url.searchParams.get('id') ?? '';
      if (!id) throw new Error('缺 orderId');
      const { order } = await queryOrder(source, id);
      const items = order.status === 'PAID' ? await source.api.refundMoneyByBooking(id) : [];
      return { order, items };
    },

    'GET /api/order': async (_body, url) => {
      const source = orderClient();
      const id = url.searchParams.get('id') ?? '';
      if (!id) throw new Error('缺 orderId');
      return queryOrder(source, id);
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

    'POST /api/task': async (body, _url, web) => {
      const config = loadConfig();
      const check = await takeDraft(body, config, web, true);
      const target = bookingTarget(body, config, true);
      const newRelease = body.mode !== 'watch' && target.replaceId === undefined;
      let bound: string | undefined;
      try { bound = loadCredentials()?.accountKey; } catch { /* 无法确认归属时跳过记录 */ }
      const tag = episodes.tag(bound ? preferenceKey(bound, config) : undefined, config);
      const getAccount = () => client().accountKey(newRelease);
      const { permit, ...scope } = await bookingOptions(body, config, getAccount, saveTask);
      const details = taskDetails(body, config, target, scope);
      // 只探路没有建单授权，复用同一次登录检查，但不把账号写入试算任务。
      const verified = newRelease && !scope.accountKey ? await getAccount() : scope.accountKey;
      if (tag && target.replaceId === undefined && (!verified || verified === bound)) details.episode = tag;
      check?.(scope.accountKey);
      const task = saveTask.execute(permit, { details, replaceId: target.replaceId });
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
      const next = configFromBody(body, config);
      saveConfig(next);
      return { ok: true, config: { ...next, serverChanKey: undefined } };
    },
  };

  return {
    id: 'badminton',
    name: '订场助手',
    supportsChoice: version === 'plan',
    prepare,
    page: '/',
    assets: ['/index.html', '/style.css', '/app.js', '/tasks.js', '/stream.js', '/agent.js', '/preferences.js', '/episodes.js', '/module-nav.js'],
    reply: async (messages, session, live) => {
      const config = loadConfig();
      const scope = agentScope(config, live?.webSession);
      const id = session === undefined ? undefined : conversationId(session, scope, live?.webSession);
      if ((live?.agentScope !== undefined && live.agentScope !== scope.page) || !scope.active())
        return { action: 'ask', text: expired };
      live?.signal.throwIfAborted();
      const text = live?.choice === undefined ? currentText(messages) : '';
      const command = preferenceCommand(text);
      const discarded = id && preferences.discard(id);
      if (id) history.discard(id);
      const query = episodeCommand(text, config, Date.now());
      if (query) {
        if (!id || !scope.profile || live?.agentScope !== scope.page)
          return { action: 'ask', text: '订场账号或会话已失效，请刷新后再查看经历。' };
        if (query.kind === 'clarify') {
          if (query.restrict) {
            if (assistant.separateMemory) return assistant.separateMemory(id, config, scope, text, live.signal, query.message);
            await assistant.clear(id);
            return { action: 'ask', text: '旧方案已撤下。' + query.message, cleared: true };
          }
          return { action: 'text', text: query.message };
        }
        const ctx = await historyContext(id, config, scope);
        live.signal.throwIfAborted();
        return { action: 'episodes', data: history.view(ctx, query) };
      }
      if (command) {
        if (command.kind === 'help') {
          const temporary = temporaryPart(text);
          if (id && temporary) {
            if (assistant.separateMemory) return assistant.separateMemory(id, config, scope, temporary, live?.signal);
            await assistant.clear(id);
            return { action: 'ask', text: '旧方案已撤下，请分开说明本次需求和长期习惯。', cleared: true };
          }
          return { action: 'text', text: command.text };
        }
        if (command.kind === 'cancel') return { action: 'text', text: discarded ? '已取消本次习惯修改。' : '没有待保存的习惯修改。' };
        if (!id || !scope.profile) return { action: 'text', text: !id ? '请在支持会话的订场页面管理习惯。' : unbound };
        if (live?.agentScope !== scope.page) return { action: 'ask', text: expired };
        try {
          const data = preferences.command({ id, profile: scope.profile, scope: scope.page }, command);
          return { action: 'preferences', data };
        } catch (error) {
          return { action: 'text', text: error instanceof Error ? error.message : '暂时无法读取习惯。' };
        }
      }
      return reply(assistant, config, scope, messages, id, live);
    },
    routes,
    errorStatus: error => error instanceof LoginExpiredError ? 401 : 400,
  };
}
