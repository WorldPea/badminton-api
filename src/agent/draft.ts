import type { AppConfig } from '../config.ts';
import { addDays, defaultWatchUntil, epochOf, formatMs, isWeekend, releaseEpoch, watchAnchorMs, watchCutoffBeforeStartMs } from '../util.ts';

type Json = Record<string, unknown>;

export const questions = {
  action: '你想先试算、立即订场、定时开抢，还是挂捡漏任务？',
  date: '想订哪一天的场？',
  window: '从几点打到几点？请给一个连续的整点时段。',
  courts: '可以选哪些场地？请按优先顺序列出，例如 B7、B6、B4。',
  courtsNeeded: '这个时段需要同时订几块场？',
  release: '希望提前几天、几点开抢？例如提前 2 天早上 7 点。',
  watch: '想盯到哪天几点？也可以说按默认截止时间。',
  unsupported: '我能试算、订场、挂定时或捡漏任务，也能查当前任务。每次处理一个时段，多时段和修改已有任务请用主页面。',
};

export function validDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && addDays(value, 0) === value;
}

export const badReply = '未能识别订场需求，请补充日期、整点时段、场地顺序和块数。';

export type BookingParams = {
  date: string; window: [string, string]; courts: string[]; courtsNeeded: number; maxPrice?: number;
  mode?: 'release' | 'watch'; daysBefore?: number; at?: string; until?: string; intervalMs?: number;
};

// 仅返回白名单内的草稿字段。授权、手机号、路由和执行结果均不由模型提供。
export function makeDraft(input: Json, config: AppConfig, now: number) {
  const { action, date, window, courts, courtsNeeded, maxPrice } = input;
  const keys = ['action', 'date', 'window', 'courts', 'courtsNeeded', 'maxPrice'];
  if (action === 'watch') keys.push('until', 'intervalSeconds');
  if (action === 'release') keys.push('daysBefore', 'at');
  if ((action !== 'book' && action !== 'preview' && action !== 'release' && action !== 'watch') ||
      Object.keys(input).some(k => !keys.includes(k))) throw new Error(badReply);
  if (!validDate(date)) throw new Error(questions.date);
  if (!Array.isArray(window) || window.length !== 2 ||
      !window.every(t => typeof t === 'string' && /^(0[89]|1\d|2[0-3]):00$/.test(t)) ||
      window[0] >= window[1]) throw new Error(questions.window);
  if (!Array.isArray(courts) || !courts.length || new Set(courts).size !== courts.length ||
      !courts.every(c => typeof c === 'string' && /^(A([1-9]|10)|B[1-7]|V[1-3])$/.test(c))) throw new Error(questions.courts);
  if (typeof courtsNeeded !== 'number' || !Number.isInteger(courtsNeeded) ||
      courtsNeeded < 1 || courtsNeeded > Math.min(4, courts.length)) throw new Error(questions.courtsNeeded);
  if (maxPrice !== undefined && (typeof maxPrice !== 'number' || !(maxPrice > 0 && maxPrice <= config.maxPrice / 100) ||
      Math.round(maxPrice * 100) / 100 !== maxPrice)) throw new Error(`原价上限需大于 0 且不超过 ${config.maxPrice / 100} 元，最多两位小数。`);

  const tz = config.release.tzOffset;
  const start = epochOf(date, window[0], tz);
  if (start <= now) throw new Error('目标时段已开始，请换一个时间。');
  const params: BookingParams = { date, window: window as [string, string], courts, courtsNeeded };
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
