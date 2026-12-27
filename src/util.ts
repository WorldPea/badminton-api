import { execFileSync, spawn } from 'node:child_process';
import { loadConfig } from './config.ts';
import { redact } from './core/diagnostics.ts';

export {
  addDays, dateFromMs, defaultWatchUntil, epochOf, formatMs, isWeekend, releaseEpoch,
  todayInTz, watchAnchorMs, watchCutoffBeforeStartMs,
} from './shared/time.ts';

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 先睡到目标前约 120ms，再分段等待。最后 30ms 每次休眠 2ms 后复查本机时间。 */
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

type NotifyDeps = {
  platform?: NodeJS.Platform;
  execFileSync?: typeof execFileSync;
  push?: (title: string, text: string) => void;
};

export function notify(title: string, text: string, deps: NotifyDeps = {}): void {
  title = redact(title);
  text = redact(text);
  const platform = deps.platform ?? process.platform;
  if (platform === 'darwin') {
    const run = deps.execFileSync ?? execFileSync;
    try {
      const esc = (s: string) =>
        s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
      run('osascript', [
        '-e',
        `display notification "${esc(text)}" with title "${esc(title)}" sound name "Glass"`,
      ], { stdio: 'ignore', timeout: 5_000 });
    } catch {
      /* 通知失败不影响主流程 */
    }
  }
  (deps.push ?? pushWeChat)(title, text);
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
    .then((r) => r.json() as Promise<{ code?: number }>)
    .then((r) => {
      if (r.code !== 0) console.error('微信推送未成功，请核对推送配置');
    })
    .catch(() => console.error('微信推送请求失败'));
}

type BeepChild = {
  on(event: 'error', listener: (err: Error) => void): unknown;
  unref(): unknown;
};

type BeepDeps = {
  platform?: NodeJS.Platform;
  spawn?: (
    command: string,
    args: readonly string[],
    options: { detached: boolean; stdio: 'ignore' },
  ) => BeepChild;
};

export function beep(deps: BeepDeps = {}): void {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin') return;
  const run = deps.spawn ?? spawn;
  try {
    // 没有 afplay 时 spawn 不同步抛错，而是异步发 'error'，不接住会让进程崩溃
    const child = run('afplay', ['/System/Library/Sounds/Glass.aiff'], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* ignore */
  }
}

export function log(message: string): void {
  const now = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  console.log(`${now}  ${redact(message)}`);
}

export function fail(message: string): never {
  console.error(`\n✗ ${redact(message)}`);
  process.exit(1);
}
