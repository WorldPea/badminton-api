import fs from 'node:fs';
import path from 'node:path';
import type { BusinessModule, Live, Route, Stage } from '../../modules.ts';
import { createApi, type MatrixCourt } from '../../api.ts';
import { createBookingAssistant } from './agent/assistant.ts';
import { loadAgentSettings, type AgentReads } from './agent/index.ts';
import { hasValidPreferences, loadPreferences } from './agent/preferences.ts';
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
import { bookingAccountKey, cardDiscount, currentAccount, fetchMatrix, paymentNote, pickSelection, submitRefund } from '../../domain.ts';
import { acquireExecution } from '../../executionOwner.ts';
import { Scheduler, checkExistingOrder, type Task } from '../../scheduler.ts';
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
  return { api, accountKey, loginChanged, readInventory: onOrderSent ? inventoryReader(credentials, 5000) : undefined };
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

function visibleTask({ accountKey, mobile, ...visible }: Task) {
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

async function reply(assistant: ReturnType<typeof createBookingAssistant>, messages: unknown, id?: string, live?: Live) {
  const progress = (stage: Stage) => { if (!live?.signal.aborted) live?.progress?.(stage); };
  const config = loadConfig();
  let api: ReturnType<typeof createApi> | undefined;
  const readApi = () => api ??= client().api;
  const { stadiumId, release, maxPrice } = config;
  const agentConfig = { stadiumId, release, maxPrice };
  const reads: AgentReads = {
    matrix: async date => {
      progress('inventory');
      return fetchMatrix(readApi(), config, date);
    },
    quote: async (date, cells) => {
      progress('quote');
      return (await cardDiscount(readApi(), config, cells, date, () => {}))?.discountedPrice ?? null;
    },
  };
  const send: typeof fetch = (url, init) => {
    progress('model');
    return fetch(url, init);
  };
  return assistant.reply(id, loadAgentSettings, agentConfig, messages, {
    reads, readPreferences: () => loadPreferences(), send, signal: live?.signal, onDelta: live?.delta, choice: live?.choice,
  });
}

export function createBadmintonModule(): BusinessModule {
  const version = process.env.BADMINTON_ASSISTANT === 'legacy' ? 'legacy' : 'plan';
  const assistant = createBookingAssistant(version);
  let scheduler: Scheduler;
  function prepare() {
    const owner = acquireExecution('server');
    return {
      start() {
        console.log(`[订场助手] ${version}`);
        scheduler = new Scheduler({
          getApi: (observe, sample, onOrderSent) => ({ ...client(observe, sample, onOrderSent), config: loadConfig() }),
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
  type OrderTarget = { api: ReturnType<typeof createApi>; id: string };
  async function queryOrder(api: OrderTarget['api'], id: string) {
    const result = await api.orderById(id);
    if (result?.order?.orderId !== id) throw new Error('查到的订单号与请求不符，请核对原订单');
    scheduler.observeOrder(result.order);
    return result;
  }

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
      await assistant.editMaxPrice(id, loadConfig(), maxPrice);
      return { maxPrice };
    },

    /**
     * 停止正在处理的对话，不影响建单和任务。stopped 为 true 表示会话没有写入，页面可以恢复原方案。
     * 为 false 表示已经处理完，结果会照常发出。以实际是否写入为准，不会出现两边各认一份草稿。
     */
    'POST /api/agent/stop': async ({ session }) => {
      const id = sessionId(session as string);
      if (!id) throw new Error('会话标识无效，请新建对话。');
      return assistant.stop(id);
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
        hasPreferences: hasValidPreferences(),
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

    'POST /api/book': async (body) => {
      if (body.confirm !== true) throw new Error(bookingRules.order.denied);
      const config = loadConfig();
      const { date, plan, mobile } = bookingTarget(body, config);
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
      const { order } = await queryOrder(api, id);
      const items = order.status === 'PAID' ? await api.refundMoneyByBooking(id) : [];
      return { order, items };
    },

    'GET /api/order': async (_body, url) => {
      const { api } = client();
      const id = url.searchParams.get('id') ?? '';
      if (!id) throw new Error('缺 orderId');
      return queryOrder(api, id);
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
      const target = bookingTarget(body, config, true);
      const newRelease = body.mode !== 'watch' && target.replaceId === undefined;
      const getAccount = () => client().accountKey(newRelease);
      const { permit, ...scope } = await bookingOptions(body, config, getAccount, saveTask);
      const details = taskDetails(body, config, target, scope);
      // 只探路没有建单授权，复用同一次登录检查，但不把账号写入试算任务。
      if (newRelease && !scope.accountKey) await getAccount();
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
    assets: ['/index.html', '/style.css', '/app.js', '/tasks.js', '/stream.js', '/agent.js', '/module-nav.js'],
    reply: (messages, sessionId, live) => reply(assistant, messages, sessionId, live),
    routes,
    errorStatus: error => error instanceof LoginExpiredError ? 401 : 400,
  };
}
