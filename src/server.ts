import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;

import { createApi, type MatrixCourt } from './api.ts';
import {
  appendOrderLog,
  loadConfig,
  loadCredentials,
  saveConfig,
  saveCredentials,
  DATA_DIR,
  type AppConfig,
} from './config.ts';
import { cardDiscount, currentAccount, fetchMatrix, paymentNote, pickSelection, placeOrder } from './domain.ts';
import { Scheduler } from './scheduler.ts';
import { LoginExpiredError, MtopClient } from './mtop.ts';
import type { Plan } from './select.ts';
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

function client() {
  const credentials = loadCredentials();
  if (!credentials) throw new Error('还没有登录态，先运行 npm run token');
  const mtop = new MtopClient(credentials, {
    onRenew: (c) => {
      credentials.c = c;
      saveCredentials(credentials);
    },
  });
  return { mtop, api: createApi(mtop), credentials };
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

function planFromBody(body: Json, config: AppConfig): Plan {
  // windows（多个窗口，按优先级）目前只开放给捡漏；其余仍是单个 window
  const windows =
    body.mode === 'watch' && Array.isArray(body.windows) && body.windows.length
      ? (body.windows as [string, string][])
      : [(body.window as [string, string] | undefined) ?? config.plan.windows[0]];
  for (const window of windows) {
    if (!window.every((t) => /^([01]\d|2[0-3]):00$/.test(String(t)))) {
      throw new Error(`时间窗口只能选整点，收到 ${window.join('-')}`);
    }
  }
  const courts = (body.courts as string[] | undefined) ?? config.plan.courts;
  return {
    windows,
    courts,
    courtsNeeded: Number(body.courtsNeeded ?? config.plan.courtsNeeded),
  };
}

const scheduler = new Scheduler({
  getApi: () => ({ api: client().api, config: loadConfig() }),
  onEvent: (line) => console.log(`[task] ${line}`),
});

const routes: Record<string, (body: Json, url: URL) => Promise<unknown>> = {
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
      config,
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
    const config = loadConfig();
    const { api } = client();
    const date = String(body.date);
    const plan = planFromBody(body, config);
    const mobile = String(body.mobile ?? config.contactMobile ?? '').trim();
    if (!/^1[3-9]\d{9}$/.test(mobile)) throw new Error('手机号格式不对');

    const records = await fetchMatrix(api, config, date);
    const selection = pickSelection(records, plan);
    if (!selection) throw new Error('没凑够想要的场次');

    const placed = await placeOrder(api, config, {
      date,
      cells: selection.plans.flatMap((p) => p.cells),
      mobile,
      ignoreDiscounts: Boolean(body.ignoreDiscounts),
    });

    appendOrderLog({
      date,
      orderId: placed.order.orderId,
      status: placed.cardPay?.paid ? 'PAID' : placed.order.status,
      cardPay: placed.cardPay,
      price: placed.order.price,
      window: selection.window,
      courts: selection.plans.map((p) => p.court),
      reserveIds: placed.payload.reserveIds,
      via: 'web',
      account: await currentAccount(api),
    });

    return {
      order: placed.order,
      cancelAt: placed.cancelAt,
      cancelAtText: formatMs(placed.cancelAt, config.release.tzOffset),
      cardPay: placed.cardPay,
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
    return api.orderById(id);
  },

  'GET /api/orders': async () => ({ account: await accountOfCredentials(), orders: readOrderLog() }),

  'GET /api/tasks': async () => {
    const config = loadConfig();
    return {
      now: Date.now(),
      tzOffset: config.release.tzOffset,
      tasks: scheduler.view(),
    };
  },

  'POST /api/task': async (body) => {
    const config = loadConfig();
    const date = String(body.date ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日期格式不对');
    const plan = planFromBody(body, config);
    if (!plan.courts.length) throw new Error('场地列表为空');
    const mobile = String(body.mobile ?? config.contactMobile ?? '').trim();
    if (!/^1[3-9]\d{9}$/.test(mobile)) throw new Error('手机号格式不对');
    const maxPrice = Math.round(Number(body.maxPrice ?? config.maxPrice / 100) * 100);

    // 捡漏：创建后立即低频轮询到截止时刻；daysBefore/at/fast 不适用
    if (body.mode === 'watch') {
      // 截止可以是 YYYY-MM-DDTHH:mm（可早于目标日期，如捡周六的场盯到周五晚），也兼容只给 HH:mm（目标日期当天）；
      // 缺省 = 每个窗口各自停在自己的截止线（工作日：时段开场的全额退款线前 10 分钟；周六日：时段最后 1 小时的全额退款线）；有窗口已过这条线就全部盯到开场
      const starts = plan.windows.map(([start]) => epochOf(date, start, config.release.tzOffset));
      const untilText = body.until == null || body.until === '' ? null : String(body.until);
      let until: number;
      let cutoffBeforeStartMs: number | undefined;
      let cutoffFromLastHour: boolean | undefined;
      if (untilText === null) {
        const fromLastHour = isWeekend(date);
        const cutoffMs = watchCutoffBeforeStartMs(date);
        const lines = plan.windows.map(([, end], i) =>
          defaultWatchUntil(watchAnchorMs(starts[i], epochOf(date, end, config.release.tzOffset), fromLastHour), cutoffMs, starts[i]),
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
      if (until <= Date.now()) throw new Error('截止时刻必须晚于当前时间');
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
        confirm: Boolean(body.confirm),
        maxPrice,
        intervalMs: bounded(body.intervalMs, 10_000, 3000, 60_000),
      });
      return { task };
    }

    const daysBefore = Number(body.daysBefore ?? config.release.daysBefore);
    const at = String(body.at ?? config.release.time);
    const releaseAt = releaseEpoch(date, daysBefore, at, config.release.tzOffset);

    const task = scheduler.create({
      date,
      plan,
      mobile,
      releaseAt,
      releaseText: `${formatMs(releaseAt, config.release.tzOffset)}（${at.slice(0, 5)}，提前 ${daysBefore} 天）`,
      confirm: Boolean(body.confirm),
      fast: Boolean(body.fast),
      maxPrice,
      timeoutMs: bounded(body.timeoutSeconds, 120, 10, 600) * 1000,
      intervalMs: bounded(body.intervalMs, 300, 300, 5000),
    });
    return { task };
  },

  'POST /api/task/cancel': async (body) => {
    const task = scheduler.cancel(String(body.id ?? ''));
    return { task };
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
    return { ok: true, config: next };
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
