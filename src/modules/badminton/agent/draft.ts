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
  const { action, date, window, courts, courtsNeeded, maxPrice } = input;
  const keys = ['action', 'date', 'window', 'courts', 'courtsNeeded', 'maxPrice'];
  if (action === 'watch') keys.push('until', 'intervalSeconds');
  if (action === 'release') keys.push('daysBefore', 'at');
  if ((action !== 'book' && action !== 'preview' && action !== 'release' && action !== 'watch') ||
      Object.keys(input).some(k => !keys.includes(k))) throw new Error(badReply);
  if (!validDate(date)) throw new Error(questions.date);
  if (!validWindow(window)) throw new Error(questions.window);
  if (!validCourts(courts)) throw new Error(questions.courts);
  if (typeof courtsNeeded !== 'number' || !Number.isInteger(courtsNeeded) ||
      courtsNeeded < 1 || courtsNeeded > Math.min(4, courts.length)) throw new Error(questions.courtsNeeded);
  if (maxPrice !== undefined) checkMaxPrice(maxPrice, config);

  const tz = config.release.tzOffset;
  const start = epochOf(date, window[0], tz);
  if (start <= now) throw new Error(startedWindow);
  const params: BookingParams = { date, window, courts, courtsNeeded };
  if (maxPrice !== undefined) params.maxPrice = maxPrice;
  let timing = '';
  let expiresAt = start;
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
      const anchor = watchAnchorMs(start, epochOf(date, window[1], tz), isWeekend(date));
      expiresAt = defaultWatchUntil(anchor, watchCutoffBeforeStartMs(date), start, now);
    } else {
      if (typeof until !== 'string' || !validDate(until.slice(0, 10)) ||
          !/^T([01]\d|2[0-3]):[0-5]\d$/.test(until.slice(10))) throw new Error(questions.watch);
      expiresAt = epochOf(until.slice(0, 10), until.slice(11), tz);
    }
    if (expiresAt <= now || expiresAt > start) throw new Error('捡漏截止时间须晚于现在，且不晚于开场。');
    const stop = formatMs(expiresAt, tz).slice(0, 16);
    Object.assign(params, { mode: 'watch', until: stop.replace(' ', 'T'), intervalMs: intervalSeconds * 1000 });
    timing = `立即开始 · ${stop} 截止 · 间隔 ${intervalSeconds} 秒`;
  }
  return { action, params, timing, expiresAt, stadiumId: config.stadiumId };
}
