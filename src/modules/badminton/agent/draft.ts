import {
  addDays, defaultWatchUntil, epochOf, formatMs, isWeekend, releaseEpoch, watchAnchorMs, watchCutoffBeforeStartMs,
} from '../../../shared/time.ts';
import { yuanToCents } from '../../../shared/money.ts';
import { badReply, questions } from './prompt.ts';
import type { AgentConfig, BookingDraft, BookingParams, JsonObject } from './types.ts';

export { badReply, questions } from './prompt.ts';
export type { BookingParams } from './types.ts';

export const startedWindow = '目标时段已开始，请换一个时间。';

export function validDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && addDays(value, 0) === value;
}

export function validWindow(value: unknown): value is [string, string] {
  return Array.isArray(value) && value.length === 2 &&
    value.every(t => typeof t === 'string' && /^(0[89]|1\d|2[0-3]):00$/.test(t)) && value[0] < value[1];
}

export function validWindows(value: unknown): value is [string, string][] {
  if (!Array.isArray(value) || value.length < 2 || value.length > 4 || !value.every(validWindow)) return false;
  const keys = value.map(w => w.join('-'));
  return new Set(keys).size === keys.length;
}

const daytimeOrder = ['14:00-16:00', '10:00-12:00', '12:00-14:00', '16:00-18:00'];
export function isDaytimeMultiPlan(windows: [string, string][], courts: string[], courtsNeeded: number): boolean {
  return (courtsNeeded === 1 || courtsNeeded === 2) &&
    windows.every(w => daytimeOrder.includes(w.join('-'))) &&
    courts.every(c => /^[BA][2-7]$/.test(c));
}

export function validCourts(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && new Set(value).size === value.length &&
    value.every(c => typeof c === 'string' && /^(A([1-9]|10)|B[1-7]|V[1-3])$/.test(c));
}

export function checkMaxPrice(value: unknown, config: AgentConfig): asserts value is number {
  try {
    yuanToCents(value, config.maxPrice);
  } catch {
    throw new Error(`原价上限需大于 0 且不超过 ${config.maxPrice / 100} 元，最多两位小数。`);
  }
}

/**
 * 校验模型参数并补全时刻。白名单按动作区分，模型不能提供授权、手机号或订单标识。
 * 草稿金额以元计。读取系统原价上限时将分换算成元。
 */
export function makeDraft(input: JsonObject, config: AgentConfig, now: number): BookingDraft {
  const { action, date, window, windows, courts, courtsNeeded, maxPrice } = input;
  const keys = ['action', 'date', 'window', 'windows', 'courts', 'courtsNeeded', 'maxPrice'];
  if (action === 'watch') keys.push('until', 'intervalSeconds');
  if (action === 'release') keys.push('daysBefore', 'at');
  if ((action !== 'book' && action !== 'preview' && action !== 'release' && action !== 'watch') ||
      Object.keys(input).some(k => !keys.includes(k))) throw new Error(badReply);
  if (!validDate(date)) throw new Error(questions.date);
  const multi = windows !== undefined ? (validWindows(windows) ? windows : undefined) : undefined;
  if (windows !== undefined && !multi) throw new Error(questions.window);
  const primaryWindow = multi ? multi[0] : window;
  if (!validWindow(primaryWindow)) throw new Error(questions.window);
  if (!validCourts(courts)) throw new Error(questions.courts);
  if (typeof courtsNeeded !== 'number' || !Number.isInteger(courtsNeeded) ||
      courtsNeeded < 1 || courtsNeeded > Math.min(4, courts.length)) throw new Error(questions.courtsNeeded);
  if (maxPrice !== undefined) checkMaxPrice(maxPrice, config);

  const tz = config.release.tzOffset;
  const allWindows = multi ?? [primaryWindow];
  const starts = allWindows.map(w => epochOf(date, w[0], tz));
  if (starts.some(s => s <= now)) throw new Error(startedWindow);
  const start = Math.min(...starts);
  let orderedWindows = multi;
  let orderedCourts = courts;
  let zoneFirst: boolean | undefined;
  if (multi && action === 'release') {
    if (!isDaytimeMultiPlan(multi, courts, courtsNeeded)) {
      throw new Error('定时抢场多时段仅支持白天 10:00–18:00 的两小时时段和 A2–A7、B2–B7 场地；其他多时段请改用捡漏或单时段。');
    }
    orderedWindows = [...multi].sort((a, b) => daytimeOrder.indexOf(a.join('-')) - daytimeOrder.indexOf(b.join('-')));
    orderedCourts = [...courts].sort((a, b) => b.localeCompare(a));
    if (orderedWindows.some((w, i) => w !== multi[i]) || orderedCourts.some((c, i) => c !== courts[i]))
      throw new Error('定时多时段的固定优先级与本次顺序不同，请改用单时段或捡漏。');
    zoneFirst = true;
  }
  const params: BookingParams = {
    date,
    window: orderedWindows ? orderedWindows[0] : primaryWindow,
    ...(orderedWindows ? { windows: orderedWindows } : {}),
    ...(zoneFirst ? { zoneFirst: true } : {}),
    courts: orderedCourts,
    courtsNeeded,
  };
  if (maxPrice !== undefined) params.maxPrice = maxPrice;
  let timing = '';
  let expiresAt = Math.max(...starts);
  if (action === 'release') {
    const { daysBefore = config.release.daysBefore, at = config.release.time } = input;
    if (typeof daysBefore !== 'number' || !Number.isInteger(daysBefore) || daysBefore < 0 || daysBefore > 14 ||
        typeof at !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(at)) throw new Error(questions.release);
    const time = at.length === 5 ? at + ':00' : at;
    expiresAt = releaseEpoch(date, daysBefore, time, tz);
    if (expiresAt <= now || expiresAt >= start) throw new Error('开抢时刻须在现在与开场之间，请调整提前天数或开抢时间。');
    Object.assign(params, { mode: 'release', daysBefore, at: time });
    timing = `${formatMs(expiresAt, tz)} 开抢 · 提前 ${daysBefore} 天`;
  }
  if (action === 'watch') {
    const { until, intervalSeconds = 10 } = input;
    if (typeof intervalSeconds !== 'number' || !Number.isInteger(intervalSeconds) || intervalSeconds < 3 || intervalSeconds > 60)
      throw new Error('捡漏间隔请填 3 到 60 的整数秒。');
    if (until === undefined) {
      const weekend = isWeekend(date);
      const cutoff = watchCutoffBeforeStartMs(date);
      const lines = (orderedWindows ?? [primaryWindow]).map(w => {
        const s = epochOf(date, w[0], tz);
        const anchor = watchAnchorMs(s, epochOf(date, w[1], tz), weekend);
        return defaultWatchUntil(anchor, cutoff, s, now);
      });
      expiresAt = Math.max(...lines);
    } else {
      if (typeof until !== 'string' || !validDate(until.slice(0, 10)) ||
          !/^T([01]\d|2[0-3]):[0-5]\d$/.test(until.slice(10))) throw new Error(questions.watch);
      expiresAt = epochOf(until.slice(0, 10), until.slice(11), tz);
    }
    if (expiresAt <= now || expiresAt > Math.max(...starts)) throw new Error('捡漏截止时间须晚于现在，且不晚于开场。');
    const stop = formatMs(expiresAt, tz).slice(0, 16);
    Object.assign(params, { mode: 'watch', until: stop.replace(' ', 'T'), intervalMs: intervalSeconds * 1000 });
    timing = `立即开始 · ${stop} 截止 · 间隔 ${intervalSeconds} 秒`;
  }
  return { action, params, timing, expiresAt, stadiumId: config.stadiumId };
}
