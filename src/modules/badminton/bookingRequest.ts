import type { Claims, Granted, Permit } from '../../core/permission.ts';
import { checkRelease, checkSnipeMargin, configTime, selectionFields, type AppConfig } from '../../config.ts';
import type { TaskInput } from '../../scheduler.ts';
import type { BookingChoice, Plan } from '../../select.ts';
import { yuanToCents } from '../../shared/money.ts';
import { addDays, defaultWatchUntil, epochOf, formatMs, isWeekend, releaseEpoch, watchAnchorMs, watchCutoffBeforeStartMs } from '../../shared/time.ts';

type Json = Record<string, unknown>;

/** 接口参数限幅：非数字用默认值，超出范围截到边界 */
function bounded(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value ?? fallback);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/** 写接口的标识、日期等只接受字符串，数组和对象不能转换成看似合法的值。没填时返回 undefined。 */
export function text(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(name + ' 必须是字符串');
  return value;
}

export function bookingDate(value: unknown): string {
  const date = text(value, 'date') ?? '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || addDays(date, 0) !== date) {
    throw new Error('日期无效');
  }
  return date;
}

/** 每一项是可独立成交的一张订单。窗口、场地并集仅供查库存和检查本人订单。 */
function orderedPlan(body: Json): Plan {
  if (!Array.isArray(body.choices) || !body.choices.length || !body.replaceId || body.mode === 'watch' ||
      ['windows','window','courts','courtsNeeded','zoneFirst','allowSingleFallback'].some(k => body[k] !== undefined)) {
    throw new Error('指定组合仅用于替换白天分区分窗定时任务，不能同时提供其他选场规则');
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

export function planFromBody(body: Json, config: AppConfig, task = false): Plan {
  if (body.confirm === true) assertExplicit(body);
  if (body.choices !== undefined) {
    if (!task) throw new Error('指定组合仅用于定时任务');
    return orderedPlan(body);
  }
  if (body.windows !== undefined && body.window !== undefined) throw new Error('不能同时提交单时段和多时段');
  const { windows, courts, courtsNeeded } = selectionFields(
    body.windows === undefined ? [body.window ?? config.plan.windows[0]] : body.windows,
    body.courts ?? config.plan.courts,
    body.courtsNeeded ?? config.plan.courtsNeeded,
  );
  if (body.zoneFirst !== undefined && typeof body.zoneFirst !== 'boolean') throw new Error('选场偏好无效');
  if (body.allowSingleFallback !== undefined && typeof body.allowSingleFallback !== 'boolean') throw new Error('单场回退选项无效');
  const zoneFirst = body.zoneFirst === true;
  const allowSingleFallback = body.allowSingleFallback === true;
  if (allowSingleFallback && (!task || !zoneFirst || courtsNeeded !== 2)) {
    throw new Error('单场回退仅适用于周末优先两块的预约任务');
  }
  if (zoneFirst) {
    const allowed = ['14:00-16:00', '10:00-12:00', '12:00-14:00', '16:00-18:00'];
    if ((!allowSingleFallback && courtsNeeded !== 1) ||
        courts.some(c => !/^[BA][2-7]$/.test(c)) || windows.some(w => !allowed.includes(w.join('-')))) {
      throw new Error('白天分区分窗模式仅支持白天四个时段和 B2–B7、A2–A7，可选单场或两块优先');
    }
    windows.sort((a, b) => allowed.indexOf(a.join('-')) - allowed.indexOf(b.join('-')));
    courts.sort((a, b) => b.localeCompare(a));
  } else if (windows.length > 1 && body.mode !== 'watch') {
    throw new Error('定时多时段请明确使用周末模式');
  }
  return { windows, courts, courtsNeeded, zoneFirst, allowSingleFallback };
}

/**
 * 一次提交可以同意的三件事，互不代替。order 是建单，限额为整单原价上限。card 是自动扣卡，限额为实际扣款上限。
 * fullPrice 是没有合格卡价时仍按原价建单，留待用户付款。限额均以分计。
 */
export const bookingRules = {
  order: { limit: true, denied: '未确认建单' },
  card: { needs: 'order', limit: true, within: 'order', denied: '储值卡支付未启用或未确认建单' },
  fullPrice: { denied: '未选择可用的付款方式' },
} as const;
type BookingRules = typeof bookingRules;

/** 授权只从授权单取得，不能随任务内容一起传入。maxPrice 是选场用的原价上限，只探路的任务也需要。 */
export type TaskDetails = Omit<TaskInput, 'confirm' | 'cardPay' | 'maxCardPayment' | 'allowFullPrice'>;

export function authorizedTask(details: TaskDetails, { order, card, fullPrice }: Granted<BookingRules>): TaskInput {
  return {
    ...details, confirm: order !== undefined, maxPrice: order ?? details.maxPrice,
    cardPay: card !== undefined, maxCardPayment: card, allowFullPrice: fullPrice === true,
  };
}

/** 把用户本次勾选和填写的内容换成一次性授权。缺少或矛盾时在查场和建单之前拒绝。 */
export async function bookingOptions(
  body: Json, config: AppConfig, getAccount: () => Promise<string>,
  operation: { authorize: (claims: Claims<BookingRules>) => Permit<BookingRules> },
) {
  for (const key of ['confirm', 'fast', 'cardPay', 'allowFullPrice', 'ignoreDiscounts']) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') throw new Error(key + ' 必须是布尔值');
  }
  const cardPay = body.cardPay === true;
  const maxPrice = body.maxPrice === undefined ? config.maxPrice : yuanToCents(body.maxPrice, config.maxPrice);
  if (cardPay && config.cardPay !== true) throw new Error(bookingRules.card.denied);
  if (!cardPay && body.allowFullPrice === false) throw new Error(bookingRules.fullPrice.denied);
  const permit = operation.authorize({
    order: body.confirm === true && maxPrice,
    card: cardPay && (() => yuanToCents(body.maxCardPayment, maxPrice)),
    fullPrice: !cardPay || body.allowFullPrice === true,
  });
  return { permit, maxPrice, accountKey: permit.granted.order ? await getAccount() : undefined };
}

export function bookingTarget(body: Json, config: AppConfig, task = false) {
  const date = bookingDate(body.date);
  if (task && body.mode !== undefined && body.mode !== 'watch' && body.mode !== 'release') throw new Error('任务模式不正确');
  const plan = planFromBody(body, config, task);
  const replaceId = task ? body.replaceId : undefined;
  if (replaceId !== undefined && (typeof replaceId !== 'string' || !replaceId ||
      (!plan.allowSingleFallback && !plan.choices) || body.mode === 'watch')) throw new Error('只能调整等待中的周末定时任务');
  const mobile = (text(body.mobile, 'mobile') ?? config.contactMobile ?? '').trim();
  if (!/^1[3-9]\d{9}$/.test(mobile)) throw new Error('手机号格式不对');
  return { date, plan, mobile, replaceId };
}

export function taskDetails(
  body: Json, config: AppConfig, target: ReturnType<typeof bookingTarget>, scope: Pick<TaskDetails, 'maxPrice' | 'accountKey'>,
): TaskDetails {
  const { date, plan, mobile } = target;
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
      until = epochOf(bookingDate(untilText.slice(0, 10)), untilText.slice(11), config.release.tzOffset);
    } else if (/^([01]\d|2[0-3]):[0-5]\d$/.test(untilText)) {
      until = epochOf(date, untilText, config.release.tzOffset);
    } else {
      throw new Error('截止时间格式应为 YYYY-MM-DDTHH:mm');
    }
    if (!Number.isFinite(until) || until <= Date.now()) throw new Error('截止时刻必须晚于当前时间');
    return {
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
    };
  }

  const daysBefore = body.daysBefore ?? config.release.daysBefore;
  const at = text(body.at, 'at') ?? config.release.time;
  checkRelease(daysBefore, at);
  const releaseAt = releaseEpoch(date, daysBefore, at, config.release.tzOffset);
  const snipeMarginMs = body.snipeMarginMs;
  checkSnipeMargin(snipeMarginMs);
  return {
    date,
    plan,
    mobile,
    releaseAt,
    releaseText: `${formatMs(releaseAt, config.release.tzOffset)}（${at.endsWith(':00') ? at.slice(0, 5) : at}，提前 ${daysBefore} 天）`,
    ...scope,
    fast: body.fast === true,
    snipeMarginMs,
    timeoutMs: bounded(body.timeoutSeconds, 120, 10, 600) * 1000,
    intervalMs: bounded(body.intervalMs, 300, 300, 5000),
  };
}

export function configFromBody(body: Json, config: AppConfig): AppConfig {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('预约配置格式错误');
  const { contactMobile = config.contactMobile, daysBefore = config.release.daysBefore, time = config.release.time,
    windows = config.plan.windows, courts = config.plan.courts, courtsNeeded = config.plan.courtsNeeded } = body;
  if (typeof contactMobile !== 'string') throw new Error('contactMobile 必须是字符串');
  if (typeof time !== 'string') throw new Error('time 必须是字符串');
  const normalized = configTime(time);
  checkRelease(daysBefore, normalized);
  return {
    ...config,
    contactMobile: contactMobile.trim(),
    plan: { ...config.plan, ...selectionFields(windows, courts, courtsNeeded) },
    release: { ...config.release, daysBefore, time: normalized },
  };
}
