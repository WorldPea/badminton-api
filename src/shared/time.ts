/** 按场馆时区计算预约日期和截止点。调用方传入的时间戳和时长均以毫秒为单位。 */

/** 全额退款线：开场前 24 小时 */
const REFUND_LINE_BEFORE_START_MS = 24 * 3600_000;

export function isWeekend(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

/** 工作日在全额退款线前留 10 分钟，周末以最后一小时的退款线为准。 */
export function watchCutoffBeforeStartMs(date: string): number {
  return isWeekend(date) ? REFUND_LINE_BEFORE_START_MS : REFUND_LINE_BEFORE_START_MS + 10 * 60_000;
}

/** 各小时格独立计退费时间。按最后一小时计算时，较早的格子可能已不能全退。 */
export function watchAnchorMs(startMs: number, endMs: number, fromLastHour: boolean): number {
  return fromLastHour ? Math.max(startMs, endMs - 3600_000) : startMs;
}

/** 单时段挂任务时若默认截止已过，沿用捡漏到开场的规则。 */
export function defaultWatchUntil(anchorMs: number, cutoffMs: number, startMs: number, now = Date.now()): number {
  const cutoff = anchorMs - cutoffMs;
  return cutoff > now ? cutoff : startMs;
}

export function todayInTz(tzOffset = '+08:00'): string {
  const sign = tzOffset.startsWith('-') ? -1 : 1;
  const [hh, mm] = tzOffset.replace(/[+-]/, '').split(':').map(Number);
  const shifted = new Date(Date.now() + sign * (hh * 60 + mm) * 60_000);
  return shifted.toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function dateFromMs(ms: number, tzOffset = '+08:00'): string {
  const sign = tzOffset.startsWith('-') ? -1 : 1;
  const [hh, mm] = tzOffset.replace(/[+-]/, '').split(':').map(Number);
  const shifted = new Date(ms + sign * (hh * 60 + mm) * 60_000);
  return shifted.toISOString().slice(0, 10);
}

export function epochOf(date: string, time: string, tzOffset = '+08:00'): number {
  return Date.parse(`${date}T${time}${tzOffset}`);
}

export function formatMs(ms: number, tzOffset = '+08:00'): string {
  const sign = tzOffset.startsWith('-') ? -1 : 1;
  const [hh, mm] = tzOffset.replace(/[+-]/, '').split(':').map(Number);
  const shifted = new Date(ms + sign * (hh * 60 + mm) * 60_000);
  return shifted.toISOString().replace('T', ' ').slice(0, 19);
}

/** 某个目标日期的开售时刻：提前 daysBefore 天的 at（按 tzOffset 解释） */
export function releaseEpoch(date: string, daysBefore: number, at: string, tzOffset = '+08:00'): number {
  return epochOf(addDays(date, -daysBefore), at, tzOffset);
}
