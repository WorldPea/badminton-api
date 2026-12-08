import fs from 'node:fs';

// 这台机器的 ~/.zshrc 里有 `export NODE_TLS_REJECT_UNAUTHORIZED=0`，
// 会把这个进程的证书校验也关掉。脚本要带着登录态请求第三方域名，显式恢复校验。
delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;

import { createApi, type MatrixCourt } from './api.ts';
import {
  appendOrderLog,
  loadConfig,
  loadCredentials,
  saveCredentials,
  type AppConfig,
} from './config.ts';
import { LoginExpiredError, MtopClient, type Credentials } from './mtop.ts';
import { buildOrderPayload } from './orderPayload.ts';
import { availabilityGrid, select, type Plan, type Selection } from './select.ts';
import { credentialsFromHar, exportProxymanHar } from './token.ts';
import {
  addDays,
  beep,
  dateFromMs,
  epochOf,
  fail,
  formatMs,
  log,
  isMobile,
  maskMobile,
  money,
  notify,
  sleep,
  table,
  todayInTz,
  waitUntil,
} from './util.ts';

const USAGE = `badminton-api — 乐动力订场客户端

  npm run doctor                     体检：配置、登录态、场馆、最近 7 天
  npm run token                      从 Proxyman 导最近一条 h5api 请求，刷新登录态
  npm run token -- --from-har a.har  用自己导出的 HAR
  npm run matrix -- --date 2026-12-19 [--json]
  npm run book -- --date 2026-12-19 [--confirm] [--now] ...
  npm run order -- --id <orderId>
  npm run cancel -- --id <orderId>    取消未支付订单，立刻释放场次
  npm run count                      「我的」页订单数

book 的可选项
  --window 10:00-12:00   时段窗口，可重复、按优先级（默认取 data/config.json）
  --courts B7,B6,B5      场地优先级
  --courts-needed 2      每个窗口要几块场
  --days-before 2        提前几天开售（会员窗口用 7）
  --at 07:00:00          开售时刻（北京时间）
  --now                  不等到开售，立刻试一次
  --timeout 120          开售后最多轮询多少秒
  --interval 300         轮询间隔（毫秒）
  --mobile 13800138000   本次下单用的预留手机号（覆盖 data/config.json）
  --max-price 500        金额上限（元）
  --confirm              真的建单；不加就是 dry-run，只探路不下单
`;

type Args = {
  positional: string[];
  flags: Map<string, string | true>;
  lists: Map<string, string[]>;
};

function parseArgs(argv: string[]): Args {
  const args: Args = { positional: [], flags: new Map(), lists: new Map() };
  const push = (key: string, value: string | true) => {
    args.flags.set(key, value);
    const list = args.lists.get(key) ?? [];
    list.push(String(value));
    args.lists.set(key, list);
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    if (!token.startsWith('--')) {
      args.positional.push(token);
      continue;
    }
    const body = token.slice(2);
    const eq = body.indexOf('=');
    if (eq >= 0) {
      push(body.slice(0, eq), body.slice(eq + 1));
      continue;
    }
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      push(body, next);
      i++;
    } else {
      push(body, true);
    }
  }
  return args;
}

function flagString(args: Args, name: string): string | undefined {
  const v = args.flags.get(name);
  return typeof v === 'string' ? v : undefined;
}

function flagNumber(args: Args, name: string, fallback: number): number {
  const v = flagString(args, name);
  if (v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clientOrFail(verbose = false) {
  const credentials = loadCredentials();
  if (!credentials) {
    fail('还没有登录态。先运行：npm run token（需要 Proxyman 正在抓 h5api.m.taobao.com）');
  }
  const config = loadConfig();
  const client = new MtopClient(credentials, {
    verbose,
    onRenew: (c) => {
      credentials.c = c;
      saveCredentials(credentials);
    },
  });
  return { client, api: createApi(client), config, credentials };
}

async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof LoginExpiredError) fail(error.message);
    throw error;
  }
}

function planFromArgs(config: AppConfig, args: Args): Plan {
  const windows = args.lists.get('window')?.map((w) => {
    const [from, to] = w.split('-');
    if (!from || !to) fail(`--window 格式应为 10:00-12:00，收到 ${w}`);
    return [from, to] as [string, string];
  });
  const courts = flagString(args, 'courts')?.split(',').map((c) => c.trim()).filter(Boolean);
  return {
    windows: windows?.length ? windows : config.plan.windows,
    courts: courts?.length ? courts : config.plan.courts,
    courtsNeeded: flagNumber(args, 'courts-needed', config.plan.courtsNeeded),
  };
}

function printSelection(selection: Selection): void {
  const rows = selection.plans.flatMap((plan) =>
    plan.cells.map((cell) => [
      cell.court,
      `${cell.startTime}-${cell.endTime}`,
      money(cell.price),
      cell.sku,
      cell.reserveId,
    ]),
  );
  console.log(table(['场地', '时段', '价格', 'SKU', '场次号'], rows));
  console.log(
    `\n合计 ${money(selection.totalPrice)}，${selection.plans.length} 块场，${selection.hours} 小时，窗口 ${selection.window[0]}-${selection.window[1]}`,
  );
}

// ---------------------------------------------------------------- doctor

async function cmdDoctor(): Promise<void> {
  const { api, config, credentials } = clientOrFail(false);

  console.log(`Node ${process.version}，data 目录就绪\n`);
  const stale = credentials.updatedAt
    ? Math.round((Date.now() - Date.parse(credentials.updatedAt)) / 60000)
    : null;
  console.log(`登录态：${stale === null ? '未知时间' : `${stale} 分钟前导入`}（来源 ${credentials.source ?? '未知'}）`);
  if (!config.contactMobile) console.log('⚠ data/config.json 里 contactMobile 还是空的，下单前必须填');

  await guard(async () => {
    const stadium = await api.stadiumDetail(config.stadiumId);
    console.log(`场馆：${stadium.name}`);
    console.log(`      ${stadium.address}｜营业 ${stadium.workdayTime}｜${stadium.businessStatus}\n`);

    const days = await api.dailySummary(config.stadiumId);
    const rows = days.map((d) => [
      dateFromMs(d.date, config.release.tzOffset).slice(5),
      d.canReserve ? '可订' : '未开放',
      String(d.usableNum ?? '-'),
      d.minPrice ? money(d.minPrice.discountedPrice) : '-',
      d.earliestPiece ? `${d.earliestPiece.startTime}-${d.earliestPiece.endTime}` : '-',
    ]);
    console.log(table(['日期', '状态', '剩余', '最低价', '最早可订'], rows));
  });

  console.log(
    `\n策略：窗口 ${config.plan.windows.map((w) => w.join('-')).join(' > ')}；场地 ${config.plan.courts.join(' > ')}；每个窗口 ${config.plan.courtsNeeded} 块场`,
  );
  console.log(
    `开售：目标日期前 ${config.release.daysBefore} 天 ${config.release.time}（${config.release.tzOffset}），金额上限 ${money(config.maxPrice)}`,
  );
}

// ---------------------------------------------------------------- token

async function cmdToken(args: Args): Promise<void> {
  const given = flagString(args, 'from-har');
  let har = given;
  if (!har) {
    log('从 Proxyman 导出 h5api 请求…');
    har = exportProxymanHar();
  }

  let credentials: Credentials;
  try {
    credentials = credentialsFromHar(har);
  } finally {
    if (!given) {
      try {
        fs.unlinkSync(har);
      } catch {
        /* ignore */
      }
    }
  }

  const client = new MtopClient(credentials, { verbose: false });
  const api = createApi(client);
  const config = loadConfig();
  const stadium = await guard(() => api.stadiumDetail(config.stadiumId));

  // 网关可能在请求过程中续了 c，落盘时用最新的
  credentials.c = client.credentials.c;
  saveCredentials(credentials);
  console.log(`✓ 登录态已保存（${credentials.xCentreToken.length} 字符，来源 ${credentials.source}）`);
  console.log(`✓ 校验通过：${stadium.name}`);
}

// ---------------------------------------------------------------- matrix

async function fetchMatrix(
  api: ReturnType<typeof createApi>,
  config: AppConfig,
  date: string,
): Promise<MatrixCourt[]> {
  const data = await api.matrixPrice({
    stadiumId: config.stadiumId,
    propertyValueId: config.propertyValueId,
    date,
  });
  return data?.records ?? [];
}

async function cmdMatrix(args: Args): Promise<void> {
  const { api, config } = clientOrFail();
  const date = flagString(args, 'date') ?? addDays(todayInTz(config.release.tzOffset), 2);
  const courts = flagString(args, 'courts')?.split(',').map((c) => c.trim()).filter(Boolean);

  const records = await guard(() => fetchMatrix(api, config, date));
  if (!records.length) fail(`${date} 没有返回任何场地，可能还没开售`);

  if (args.flags.get('json')) {
    console.log(JSON.stringify(records, null, 2));
    return;
  }

  const allRows = records.flatMap((c) => c.rowList);
  const onSale = allRows.some((r) => r.inSell === 'AVALIABLE_FOR_SALE');
  if (!onSale) {
    console.log(`${date}：还没开售（${records.length} 块场、${allRows.length} 格，全部未开放）`);
    return;
  }

  const grid = availabilityGrid(records, courts);
  const header = ['场地', ...grid.columns];
  const rows = grid.rows.map((row) => [
    row.court,
    ...row.cells.map((c) => {
      if (c === null) return '·';
      if (!c.onSale) return '未';
      return c.bookable ? money(c.price) : '×';
    }),
  ]);
  console.log(table(header, rows));

  const bookable = allRows.filter((r) => r.inSell === 'AVALIABLE_FOR_SALE' && r.inventory === 1).length;
  console.log(`\n${date}：${records.length} 块场，${bookable}/${allRows.length} 格可订（¥ 可订、× 已订、未 未开售、· 无此时段）`);
}

// ---------------------------------------------------------------- book

async function cmdBook(args: Args): Promise<void> {
  const { api, config, client } = clientOrFail(!!args.flags.get('verbose'));
  const plan = planFromArgs(config, args);
  const date = flagString(args, 'date') ?? addDays(todayInTz(config.release.tzOffset), config.release.daysBefore);
  const confirm = Boolean(args.flags.get('confirm'));
  const now = Boolean(args.flags.get('now'));
  const daysBefore = flagNumber(args, 'days-before', config.release.daysBefore);
  const at = flagString(args, 'at') ?? config.release.time;
  const interval = flagNumber(args, 'interval', config.pollIntervalMs);
  const timeoutMs = flagNumber(args, 'timeout', now ? 0 : 120) * 1000;
  const maxPrice = Math.round(flagNumber(args, 'max-price', config.maxPrice / 100) * 100);

  const mobile = flagString(args, 'mobile') ?? config.contactMobile;
  if (mobile && !isMobile(mobile)) fail(`手机号格式不对：${maskMobile(mobile)}（要 11 位大陆手机号）`);
  if (confirm && !mobile) fail('没有手机号：填 data/config.json 的 contactMobile，或加 --mobile');

  // 预热：先跑一次轻请求，既验证登录态，又把 DNS/TLS 连接建好，别让握手吃掉开售那一下的延迟
  const warmStart = Date.now();
  await guard(async () => {
    const stadium = await api.stadiumDetail(config.stadiumId);
    log(`登录态有效（${stadium.name}），连接预热 ${Date.now() - warmStart}ms`);
  });

  const releaseDate = addDays(date, -daysBefore);
  const releaseAt = epochOf(releaseDate, at, config.release.tzOffset);

  console.log(`目标：${date}｜窗口 ${plan.windows.map((w) => w.join('-')).join(' > ')}｜场地 ${plan.courts.slice(0, plan.courtsNeeded).join('/')}｜${confirm ? '会建单' : 'dry-run'}${mobile ? `｜预留手机号 ${maskMobile(mobile)}` : ''}`);

  if (!now && Date.now() < releaseAt - 400) {
    log(`等待开售 ${formatMs(releaseAt, config.release.tzOffset)}（${Math.round((releaseAt - Date.now()) / 1000)}s）`);
    await waitUntil(releaseAt - 400);
  }

  const deadline = Date.now() + Math.max(timeoutMs, 0);
  let attempt = 0;
  let selection: Selection | null = null;
  let lastRecords: MatrixCourt[] = [];
  const startedAt = Date.now();

  while (true) {
    attempt++;
    const fetchStart = Date.now();
    const records = await guard(() => fetchMatrix(api, config, date));
    if (process.env.BADMINTON_DEBUG) {
      log(`matrix 整包 ${Date.now() - fetchStart}ms（响应头 ${client.lastLatencyMs}ms）`);
    }
    lastRecords = records;
    selection = records.length ? select(records, plan) : null;
    if (selection) break;
    if (Date.now() >= deadline) break;
    if (attempt % 20 === 0) {
      const left = Math.max(0, Math.round((deadline - Date.now()) / 1000));
      log(`第 ${attempt} 次轮询，还没有凑够 ${plan.courtsNeeded} 块场（剩 ${left}s）`);
    }
    await sleep(interval);
  }

  if (!selection) {
    const onSale = lastRecords.some((c) => c.rowList.some((r) => r.inSell === 'AVALIABLE_FOR_SALE'));
    if (!onSale) {
      fail(`${date} 还没开售（全部 NO_AVALIABLE_FOR_SALE）。确认 --days-before 和 --at 是否对，会员窗口通常是提前 7 天 07:00。`);
    }
    notify('没抢到', `${date} ${plan.windows[0].join('-')} 没凑够 ${plan.courtsNeeded} 块场`);
    fail(`轮询 ${attempt} 次（${((Date.now() - startedAt) / 1000).toFixed(1)}s）没凑够 ${plan.courtsNeeded} 块场`);
  }

  const elapsed = (Date.now() - startedAt) / 1000;
  beep();
  log(`命中（第 ${attempt} 次，${elapsed.toFixed(1)}s，最近一次请求 ${client.lastLatencyMs}ms）`);
  printSelection(selection);

  if (selection.totalPrice > maxPrice) {
    fail(`合计 ${money(selection.totalPrice)} 超过上限 ${money(maxPrice)}，不建单`);
  }
  const cells = selection.plans.flatMap((p) => p.cells);

  if (args.flags.get('print-payload')) {
    const preview = buildOrderPayload({
      stadiumId: config.stadiumId,
      date,
      contactMobile: mobile || '13800000000',
      cells,
    });
    console.log('\n订单请求体（手机号打码）：');
    console.log(JSON.stringify({ ...preview.data, contactMobile: '***' }, null, 2));
    console.log(`sign: ${preview.sign}（${preview.sign.length} 位十六进制）`);
    console.log('（预览用固定手机号占位；真正发送时会重新取时间戳和 nonce）');
  }

  if (!confirm) {
    console.log('\n干跑结束，没有下单。确认无误后加 --confirm 再来一次。');
    return;
  }
  const reserveItemsCheck = cells.map((c) => ({
    reserveId: c.reserveId,
    commoditySkuId: c.sku,
    pieceId: c.pieceId,
    reservePrice: c.price,
  }));

  await guard(async () => {
    const check = await api.checkSelectedPiece({ stadiumId: config.stadiumId, reserveItems: reserveItemsCheck });
    if (!check.canReserve) fail(`场次校验没通过：${check.message ?? '可能刚被订走'}`);
    log(`场次校验通过（服务端计价 ${money(check.orderPrice.discountedPrice)}）`);

    const skus = [...new Set(cells.map((c) => c.sku))];
    const condition = await api.conditionCheck({ commoditySkuIds: skus });
    if (!condition.isPass) fail(`下单前置校验没通过：${condition.notPassMsg ?? condition.notPassCode ?? '未知原因'}`);
    log('下单前置校验通过');

    const discounts = await api.totalDiscountItems({
      stadiumId: config.stadiumId,
      commoditySkuIds: skus,
      originalPrice: check.orderPrice.originPrice,
    });
    if ((discounts.discountItems ?? []).length > 0) {
      console.log('\n⚠ 这个账户还有可用优惠，本脚本不会替你选券，用原价建单会漏掉优惠。');
      console.log('  想用优惠的话，请在小程序里下单；确认按原价来就加 --ignore-discounts。');
      if (!args.flags.get('ignore-discounts')) return;
    }

    const payload = buildOrderPayload({
      stadiumId: config.stadiumId,
      date,
      contactMobile: mobile,
      cells,
    });

    const result = await api.createOrder({ data: payload.data, sign: payload.sign });
    const order = result.order;
    const cancelAt = order.orderCancelTime || payload.timestamp + 15 * 60_000;

    appendOrderLog({
      date,
      orderId: order.orderId,
      status: order.status,
      price: order.price,
      window: selection!.window,
      courts: selection!.plans.map((p) => p.court),
      reserveIds: payload.reserveIds,
    });

    console.log(`\n✓ 建单成功：${order.orderId}｜${order.status}｜${money(order.price)}`);
    console.log(`  请在 ${formatMs(cancelAt, config.release.tzOffset)} 前到小程序「我的 → 场馆订单」支付，超时自动取消。`);

    const verified = await api.orderById(order.orderId).catch(() => null);
    if (verified) {
      console.log(`  回读确认：${verified.order.status}｜${money(verified.order.price)}｜子订单 ${verified.order.subOrders.length} 张`);
    }
    notify('建单成功', `${date} ${selection!.window.join('-')} ${money(order.price)}，15 分钟内去支付`);
  });
}

// ---------------------------------------------------------------- order / count

async function cmdOrder(args: Args): Promise<void> {
  const { api } = clientOrFail();
  const id = flagString(args, 'id') ?? args.positional[1];
  if (!id) fail('缺少 --id');

  await guard(async () => {
    const { order } = await api.orderById(id);
    console.log(`订单 ${order.orderId}`);
    console.log(`状态 ${order.status}｜应付 ${money(order.price)}｜已付 ${money(order.payment)}｜退款 ${money(order.refund ?? 0)} (${order.refundStatus})`);
    const rows = (order.subOrders ?? []).map((s) => [
      s.subOrderId,
      s.commoditySkuTitle,
      String(s.commoditySkuAmount),
      money(s.commoditySkuPrice),
      s.refundStatus,
    ]);
    console.log(table(['子订单', '商品', '数量', '单价', '退款'], rows));
  });
}

async function cmdCancel(args: Args): Promise<void> {
  const { api } = clientOrFail();
  const id = flagString(args, 'id') ?? args.positional[1];
  if (!id) fail('缺少 --id');

  await guard(async () => {
    const { order } = await api.orderById(id);

    if (order.status === 'UNPAID') {
      const ok = await api.closeOrder(id);
      if (!ok) fail(`取消 ${id} 失败`);
      console.log(`✓ 已取消未支付订单 ${id}，场次已释放`);
      return;
    }

    if (order.status !== 'PAID') fail(`订单当前是 ${order.status}，没法取消`);

    // 已支付：按子订单原路退款
    const preview = await api.refundMoneyByBooking(id);
    if (!preview.length) fail('没查到可退的子订单');
    console.log(
      table(
        ['子订单', '场地', '时段', '可退', '状态'],
        preview.map((p) => [
          p.subOrderId,
          p.courtName ?? '-',
          `${p.startTime ?? ''}-${p.endTime ?? ''}`,
          money(p.refundMoney),
          p.refundStatus,
        ]),
      ),
    );

    const refundable = preview.filter((p) => p.refundStatus === 'NONE');
    if (!refundable.length) fail('没有可退的子订单（可能已在退款中或已退完）');
    const total = refundable.reduce((sum, p) => sum + p.refundMoney, 0);

    const results = await api.startRefund({
      orderId: id,
      subOrderIds: refundable.map((p) => p.subOrderId),
    });
    for (const r of results) {
      console.log(
        `✓ 退款已受理：${r.refundId}｜${money(r.amount)}｜${r.status}｜${r.refundMethod}${r.failureMessage ? `｜${r.failureMessage}` : ''}`,
      );
    }
    console.log(`  合计申请退款 ${money(total)}，原路退回`);

    const after = await api.orderById(id);
    const sub = after.order.subOrders.map((s) => `${s.subOrderId}:${s.refundStatus}`).join('  ');
    console.log(`  订单状态 ${after.order.status}｜子订单退款状态 ${sub}`);
    if (results.some((r) => r.status === 'PROCESSING')) {
      console.log('  退款处理中，过一两天看银行卡/微信到账；订单详情里状态跳动以小程序为准。');
    }
  });
}

async function cmdCount(): Promise<void> {
  const { api } = clientOrFail();
  await guard(async () => {
    const counts = await api.orderCountByStatus();
    console.log(Object.entries(counts).map(([k, v]) => `${k}=${v}`).join('  '));
  });
}

// ---------------------------------------------------------------- main

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  switch (command) {
    case 'doctor':
      return cmdDoctor();
    case 'token':
      return cmdToken(args);
    case 'matrix':
      return cmdMatrix(args);
    case 'book':
      return cmdBook(args);
    case 'order':
      return cmdOrder(args);
    case 'cancel':
      return cmdCancel(args);
    case 'count':
      return cmdCount();
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      console.log(USAGE);
      return;
    default:
      fail(`未知命令 ${command}\n\n${USAGE}`);
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  fail(message);
});
