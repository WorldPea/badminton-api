import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;

import { createApi, type MatrixCourt } from './api.ts';
import { agentReply, loadAgentSettings } from './agent/index.ts';
import {
  loadConfig,
  loadCredentials,
  saveConfig,
  saveCredentials,
  DATA_DIR,
  type AppConfig,
} from './config.ts';
import { cardDiscount, currentAccount, fetchMatrix, paymentNote, pickSelection } from './domain.ts';
import { Scheduler, checkExistingOrder, type Task } from './scheduler.ts';
import { LoginExpiredError, MtopClient } from './mtop.ts';
import { inventoryReader, orderTransport, type PrefetchRead } from './prefetch.ts';
import type { BookingChoice, Plan } from './select.ts';
import type { RequestObservation } from './requestObservation.ts';
import { availabilityGrid, cellOf, isBookable } from './select.ts';
import { addDays, dateFromMs, defaultWatchUntil, isWeekend, watchAnchorMs, watchCutoffBeforeStartMs, epochOf, formatMs, money, releaseEpoch, todayInTz } from './util.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(root, 'public');

const PORT = Number(process.argv[process.argv.indexOf('--port') + 1]) || 8790;
/**
 * 登录态寿命没有测准（已观察到至少 5.5 小时，见 data/token-life*.log），这里的 2 小时只作页面展示用。
 * 挂任务时不再按它预估过期并告警：定时抢场开售前 5 分钟会真实预检，捡漏遇失效会暂停等重新导入。
 */
const TOKEN_ESTIMATE_MINUTES = 120;
const HOST = '127.0.0.1';

type Json = Record<string, unknown>;

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function readBody(req: http.IncomingMessage): Promise<Json> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) reject(new Error('请求体过大'));
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw) as Json);
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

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

function bookingDate(value: unknown): string {
  const date = String(value ?? '');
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

function planFromBody(body: Json, config: AppConfig, task = false): Plan {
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

async function bookingOptions(body: Json, config: AppConfig, getAccount: () => Promise<string>) {
  for (const key of ['confirm', 'fast', 'cardPay', 'allowFullPrice', 'ignoreDiscounts']) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') throw new Error(key + ' 必须是布尔值');
  }
  const confirm = body.confirm === true;
  const cardPay = body.cardPay === true;
  const maxPrice = cents(body.maxPrice === undefined ? config.maxPrice / 100 : body.maxPrice, config.maxPrice);
  if (cardPay && (!confirm || config.cardPay !== true)) throw new Error('储值卡支付未启用或未确认建单');
  if (!cardPay && body.allowFullPrice === false) throw new Error('未选择可用的付款方式');
  const maxCardPayment = cardPay ? cents(body.maxCardPayment, maxPrice) : undefined;
  const accountKey = confirm ? await getAccount() : undefined;
  return { confirm, cardPay, maxPrice, maxCardPayment, allowFullPrice: !cardPay || body.allowFullPrice === true, accountKey };
}

const scheduler = new Scheduler({
  getApi: (observe, sample, onOrderSent) => ({ ...client(observe, sample, onOrderSent), config: loadConfig() }),
  replayDir: path.join(DATA_DIR, 'replays'),
  onEvent: (line) => console.log(`[task] ${line}`),
});

function visibleTask({ accountKey, mobile, ...visible }: Task) {
  return visible;
}

const routes: Record<string, (body: Json, url: URL) => Promise<unknown>> = {
  'POST /api/agent': async (body) => {
    if (!body || !Array.isArray(body.messages) || Object.keys(body).length !== 1) throw new Error('请只提交对话消息。');
    const config = loadConfig();
    let api: ReturnType<typeof createApi> | undefined;
    const readApi = () => api ??= client().api;
    const { stadiumId, release, maxPrice } = config;
    return agentReply(loadAgentSettings(), { stadiumId, release, maxPrice }, body.messages, {
      reads: {
        matrix: date => fetchMatrix(readApi(), config, date),
        quote: async (date, cells) => (await cardDiscount(readApi(), config, cells, date, () => {}))?.discountedPrice ?? null,
      },
    });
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
    if (body.confirm !== true) throw new Error('未确认建单');
    const config = loadConfig();
    const date = bookingDate(body.date);
    const plan = planFromBody(body, config);
    const mobile = String(body.mobile ?? config.contactMobile ?? '').trim();
    if (!/^1[3-9]\d{9}$/.test(mobile)) throw new Error('手机号格式不对');
    const { api, accountKey } = client();
    const limits = await bookingOptions(body, config, accountKey);
    const records = await fetchMatrix(api, config, date);
    checkExistingOrder(records, plan);
    const selection = pickSelection(records, plan);
    if (!selection) throw new Error('没凑够想要的场次');
    const placed = await scheduler.bookNow({
      date, plan, mobile, ...limits, releaseAt: Date.now(), releaseText: '立即预约',
    }, selection, api, config, body.ignoreDiscounts === true);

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
    const id = String(body.orderId ?? '');
    if (!id) throw new Error('缺 orderId');
    const { order } = await api.orderById(id);

    if (order.status === 'UNPAID') {
      const ok = await api.closeOrder(id);
      if (!ok) throw new Error('取消失败');
      scheduler.observeOrder({ orderId: id, status: 'CLOSED' });
      return { action: 'closed', message: `已取消未支付订单 ${id}，场次已释放` };
    }
    if (order.status !== 'PAID') throw new Error(`订单状态 ${order.status}，无法取消`);

    const preview = await api.refundMoneyByBooking(id);
    const refundable = preview.filter((p) => p.refundStatus === 'NONE');
    if (!refundable.length) throw new Error('没有可退的子订单');
    const results = await api.startRefund({
      orderId: id,
      subOrderIds: refundable.map((p) => p.subOrderId),
    });
    return {
      action: 'refunded',
      message: results
        .map((r) => `退款已受理 ${r.refundId}：${money(r.amount)}${r.status === 'PROCESSING' ? '，处理中' : ` ${r.status}`}`)
        .join('；'),
      refunds: results,
    };
  },

  /** 只读：退款前给页面看实时状态和每个子订单能退多少，不发起退款 */
  'GET /api/refund/preview': async (_body, url) => {
    const { api } = client();
    const id = url.searchParams.get('id') ?? '';
    if (!id) throw new Error('缺 orderId');
    const { order } = await api.orderById(id);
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
    if (body.mode !== undefined && !['watch', 'release'].includes(String(body.mode))) throw new Error('任务模式不正确');
    const plan = planFromBody(body, config, true);
    if (body.replaceId !== undefined && (typeof body.replaceId !== 'string' || !body.replaceId ||
        (!plan.allowSingleFallback && !plan.choices) || body.mode === 'watch')) throw new Error('只能调整等待中的周末定时任务');
    if (!plan.courts.length) throw new Error('场地列表为空');
    const mobile = String(body.mobile ?? config.contactMobile ?? '').trim();
    if (!/^1[3-9]\d{9}$/.test(mobile)) throw new Error('手机号格式不对');
    const limits = await bookingOptions(body, config, () => client().accountKey());

    // 捡漏：创建后立即低频轮询到截止时刻；daysBefore/at/fast 不适用
    if (body.mode === 'watch') {
      // 截止可以是 YYYY-MM-DDTHH:mm（可早于目标日期，如捡周六的场盯到周五晚），也兼容只给 HH:mm（目标日期当天）；
      // 缺省 = 每个窗口各自停在自己的截止线（工作日：时段开场的全额退款线前 10 分钟；周六日：时段最后 1 小时的全额退款线）；多窗口独立计算，已过线的窗口不再参与
      const starts = plan.windows.map(([start]) => epochOf(date, start, config.release.tzOffset));
      const untilText = body.until == null || body.until === '' ? null : String(body.until);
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
      const task = scheduler.create({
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
        ...limits,
        intervalMs: bounded(body.intervalMs, 10_000, 3000, 60_000),
      });
      return { task: visibleTask(task) };
    }

    const daysBefore = Number(body.daysBefore ?? config.release.daysBefore);
    const at = String(body.at ?? config.release.time);
    if (!Number.isSafeInteger(daysBefore) || daysBefore < 0 || daysBefore > 14 ||
        !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(at)) throw new Error('开售时间无效');
    const releaseAt = releaseEpoch(date, daysBefore, at, config.release.tzOffset);
    const snipeMarginMs = body.snipeMarginMs;
    if (snipeMarginMs !== undefined && (typeof snipeMarginMs !== 'number' || !Number.isSafeInteger(snipeMarginMs) ||
        Math.abs(snipeMarginMs) > 1000)) throw new Error('首发提前量应为 -1000 到 1000 之间的整数毫秒');

    const input = {
      date,
      plan,
      mobile,
      releaseAt,
      releaseText: `${formatMs(releaseAt, config.release.tzOffset)}（${at.slice(0, 5)}，提前 ${daysBefore} 天）`,
      ...limits,
      fast: body.fast === true,
      snipeMarginMs: snipeMarginMs as number | undefined,
      timeoutMs: bounded(body.timeoutSeconds, 120, 10, 600) * 1000,
      intervalMs: bounded(body.intervalMs, 300, 300, 5000),
    };
    const task = typeof body.replaceId === 'string'
      ? scheduler.upgradeWaiting(body.replaceId, input)
      : scheduler.create(input);
    return { task: visibleTask(task) };
  },

  'POST /api/task/cancel': async (body) => {
    const task = scheduler.cancel(String(body.id ?? ''));
    return { task: visibleTask(task) };
  },

  'POST /api/task/remove': async (body) => {
    scheduler.remove(String(body.id ?? ''));
    return { ok: true };
  },

  'POST /api/config': async (body) => {
    const config = loadConfig();
    const next: AppConfig = {
      ...config,
      contactMobile: String(body.contactMobile ?? config.contactMobile).trim(),
      plan: {
        windows: (body.windows as [string, string][] | undefined) ?? config.plan.windows,
        courts: (body.courts as string[] | undefined) ?? config.plan.courts,
        courtsNeeded: Number(body.courtsNeeded ?? config.plan.courtsNeeded),
      },
      release: {
        daysBefore: Number(body.daysBefore ?? config.release.daysBefore),
        time: String(body.time ?? config.release.time),
        tzOffset: config.release.tzOffset,
      },
    };
    saveConfig(next);
    return { ok: true, config: { ...next, serverChanKey: undefined } };
  },
};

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

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function serveStatic(res: http.ServerResponse, pathname: string): void {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file)) {
    res.writeHead(404).end('not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);

  if (!url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname);

  if (req.method === 'POST') {
    // 只接受本页发来的请求，挡住其他站点借浏览器打本地服务
    const origin = req.headers.origin;
    if (origin && origin !== `http://${HOST}:${PORT}`) {
      return json(res, 403, { error: '非法来源' });
    }
  }

  const handler = routes[`${req.method} ${url.pathname}`];
  if (!handler) return json(res, 404, { error: `没有这个接口：${req.method} ${url.pathname}` });

  try {
    const body = req.method === 'POST' ? await readBody(req) : {};
    json(res, 200, await handler(body, url));
  } catch (error) {
    const err = error as Error;
    const status = err instanceof LoginExpiredError ? 401 : 400;
    json(res, status, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`open http://${HOST}:${PORT}`);
});
