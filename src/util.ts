import { execFileSync, spawn } from 'node:child_process';
import { loadConfig } from './config.ts';

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 等到某个时间点：先粗睡，最后 120ms 内自旋，避免 setTimeout 抖动 */
export async function waitUntil(epochMs: number): Promise<void> {
  const coarse = epochMs - Date.now() - 120;
  if (coarse > 0) await sleep(coarse);
  while (Date.now() < epochMs) {
    const left = epochMs - Date.now();
    if (left > 30) await sleep(left - 20);
    else await sleep(2);
  }
}

const CJK = /[\u1100-\u115f\u2e80-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/;

export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += CJK.test(ch) ? 2 : 1;
  return width;
}

export function pad(text: string, width: number, align: 'left' | 'right' = 'left'): string {
  const gap = Math.max(0, width - displayWidth(text));
  return align === 'right' ? ' '.repeat(gap) + text : text + ' '.repeat(gap);
}

export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) =>
    Math.max(displayWidth(h), ...rows.map((r) => displayWidth(r[i] ?? ''))),
  );
  const line = (cells: string[]) =>
    cells.map((c, i) => pad(c, widths[i], i === 0 ? 'left' : 'right')).join('  ');
  return [line(headers), widths.map((w) => '─'.repeat(w)).join('  '), ...rows.map(line)].join('\n');
}

export function money(cents: number): string {
  return `¥${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
}

export function maskMobile(mobile: string): string {
  return mobile.length >= 11 ? `${mobile.slice(0, 3)}****${mobile.slice(-4)}` : mobile;
}

export function isMobile(mobile: string): boolean {
  return /^1[3-9]\d{9}$/.test(mobile);
}

export function notify(title: string, text: string): void {
  try {
    const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    execFileSync('osascript', [
      '-e',
      `display notification "${esc(text)}" with title "${esc(title)}" sound name "Glass"`,
    ], { stdio: 'ignore' });
  } catch {
    /* 通知失败不影响主流程 */
  }
  pushWeChat(title, text);
}

/** 配了 serverChanKey 就经 Server酱 推到微信（免费每天 5 条）；不等结果，失败只打日志 */
function pushWeChat(title: string, text: string): void {
  let key: string | undefined;
  try {
    key = loadConfig().serverChanKey;
  } catch {
    return;
  }
  if (!key) return;
  fetch(`https://sctapi.ftqq.com/${encodeURIComponent(key)}.send`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    // title 上限 32 字且不能换行
    body: new URLSearchParams({ title: title.replace(/\s+/g, ' ').slice(0, 32), desp: text }),
    signal: AbortSignal.timeout(10_000),
  })
    .then((r) => r.json() as Promise<{ code?: number; message?: string }>)
    .then((r) => {
      if (r.code !== 0) console.error(`微信推送失败：${r.message ?? JSON.stringify(r)}`);
    })
    .catch((error: Error) => console.error(`微信推送失败：${error.message}`));
}

/** 全额退款线：开场前 24 小时 */
const REFUND_LINE_BEFORE_START_MS = 24 * 3600_000;

export function isWeekend(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

/**
 * 捡漏默认在截止基准前多久停：工作日停在全额退款线前 10 分钟，留时间决定退不退；
 * 周六日一定去打，不留缓冲，直接停在全额退款线。
 */
export function watchCutoffBeforeStartMs(date: string): number {
  return isWeekend(date) ? REFUND_LINE_BEFORE_START_MS : REFUND_LINE_BEFORE_START_MS + 10 * 60_000;
}

/**
 * 捡漏截止按哪一刻算：退款按每个 1 小时格各自的开场走阶梯（≥24h 全退、≥12h 退 70%、≥6h 退 50%）。
 * 周六日都是 1 小时格，按时段里最后 1 小时的开场算：抢到时最后那小时还能全额退，前面的按阶梯退；
 * 工作日只盯 20–22 这种 2 小时合并格，按时段开场算。
 */
export function watchAnchorMs(startMs: number, endMs: number, fromLastHour: boolean): number {
  return fromLastHour ? Math.max(startMs, endMs - 3600_000) : startMs;
}

/** 捡漏默认截止：截止基准前 cutoffMs 还没过就停在那，否则盯到开场 */
export function defaultWatchUntil(anchorMs: number, cutoffMs: number, startMs: number, now = Date.now()): number {
  const cutoff = anchorMs - cutoffMs;
  return cutoff > now ? cutoff : startMs;
}

export function beep(): void {
  try {
    spawn('afplay', ['/System/Library/Sounds/Glass.aiff'], { detached: true, stdio: 'ignore' }).unref();
  } catch {
    /* ignore */
  }
}

export function log(message: string): void {
  const now = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  console.log(`${now}  ${message}`);
}

export function fail(message: string): never {
  console.error(`\n✗ ${message}`);
  process.exit(1);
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
