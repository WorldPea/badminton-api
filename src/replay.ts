import fs from 'node:fs/promises';
import path from 'node:path';
import { localNow } from './clock.ts';
import { runtime, type RuntimeInfo } from './core/runtime.ts';
import { redact } from './core/diagnostics.ts';
import type { Task } from './scheduler.ts';
import type { BookingChoice } from './select.ts';
import type { RequestObservation } from './requestObservation.ts';
import { reviewSummary } from './reviewSummary.ts';

type Data =
  | (RequestObservation & { sameAs?: number; sampleOffset?: number })
  | { kind: 'plan'; date: string; releaseAt: number; mode: string; windows: string[][]; courts: string[]; choices?: BookingChoice[];
      maxPrice: number; maxCardPayment?: number; cardPay: boolean; allowFullPrice: boolean;
      confirm: boolean; fast: boolean; zoneFirst: boolean; courtsNeeded: number; allowSingleFallback?: boolean; restored: boolean;
      runtime?: RuntimeInfo }
  | { kind: 'clock'; offset: number; rtt: number; samples: number }
  | { kind: 'aim'; sendAt: number; marginMs: number }
  | { kind: 'candidates'; options: { court: string; window: string[]; original: number; quote?: number }[] }
  | { kind: 'choice'; court: string; window: string[]; original: number }
  | { kind: 'stage'; code: string }
  | { kind: 'end'; outcome: string; payment?: string; court?: string; window?: string[]; amount?: number };

export type Phase = 'waiting' | 'preflight' | 'prearm' | 'calibration' | 'recheck' | 'snipe' | 'prefetch' | 'poll' | 'watch' | 'sample' | 'finish';
export type ReplayEvent = { at: number; phase: Phase; offsetMs?: number } & Data;

const courtName = (name: string) => /^[ABV]\d{1,2}$/.test(name);
const hour = (time: string) => /^\d\d:\d\d$/.test(time);

/** 复盘只接收脱敏投影。按任务串行异步追加，不在下单路径等待文件系统。 */
export class Replay {
  private base: string;
  private plan!: Extract<Data, { kind: 'plan' }>;
  private previous = new Map<string, { content: string; at: number }>();
  private queue: ReplayEvent[] = [];
  private flushing = false;
  private ended = false;
  private initialized = false;
  private offsetMs?: number;
  private failed = false;
  private onFailure?: (text: string) => void;

  get ready(): boolean {
    return this.initialized && !this.failed;
  }

  constructor(directory: string, task: Task, restored: boolean, onFailure?: (text: string) => void) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(task.date) || !/^[a-zA-Z0-9_-]{1,64}$/.test(task.id)) throw new Error('任务标识无效');
    this.base = path.join(directory, task.date + '-' + task.id);
    this.onFailure = onFailure;
    this.updatePlan(task, restored);
  }

  updatePlan(task: Task, restored = false) {
    this.plan = {
      kind: 'plan', date: task.date, releaseAt: task.releaseAt, mode: task.mode ?? 'release', restored, runtime,
      windows: task.plan.windows.filter(w => w.length === 2 && w.every(hour)), courts: task.plan.courts.filter(courtName),
      choices: task.plan.choices?.filter(c => c.window.length === 2 && c.window.every(hour) &&
        c.courts.length > 0 && c.courts.length <= 2 && c.courts.every(courtName))
        .map(c => ({ window: [c.window[0], c.window[1]], courts: [...c.courts] })),
      courtsNeeded: task.plan.courtsNeeded, zoneFirst: !!task.plan.zoneFirst, fast: !!task.fast, confirm: !!task.confirm,
      allowSingleFallback: task.plan.allowSingleFallback === true,
      maxPrice: task.maxPrice, maxCardPayment: task.maxCardPayment,
      cardPay: !!task.cardPay, allowFullPrice: task.allowFullPrice ?? !task.cardPay,
    };
    this.add('waiting', this.plan);
  }

  observer(phase: Phase) {
    return (data: RequestObservation) => this.add(phase, data);
  }

  add(phase: Phase, data: Data) {
    if (this.failed) return;
    if (data.kind === 'clock') this.offsetMs = data.offset;
    if (data.kind === 'end') this.ended = true;
    this.queue.push({ ...data, phase, at: Math.round(localNow()), offsetMs: this.offsetMs });
    if (!this.flushing) {
      this.flushing = true;
      setImmediate(() => void this.flush());
    }
  }

  private encode(event: ReplayEvent) {
    if (event.kind === 'stage') event.code = redact(event.code);
    if (event.kind === 'end') {
      event.outcome = redact(event.outcome);
      if (event.payment) event.payment = redact(event.payment);
    }
    if (event.kind === 'choice' || event.kind === 'end') {
      if (event.court && !event.court.split('/').every(courtName)) event.court = '未知';
      if (event.window && !event.window.every(hour)) event.window = [];
    }
    if (event.kind === 'candidates') {
      event.options = event.options.filter(c => c.court.split('/').every(courtName) && c.window.every(hour) &&
        (!this.plan.choices || this.plan.choices.some(option =>
          option.courts.join('/') === c.court && option.window.join('-') === c.window.join('-'))));
    }
    if (event.kind === 'request' && event.cells && event.received != null) {
      const { courts, windows, choices } = this.plan;
      event.cells = event.cells.filter(c => choices
        ? choices.some(o => o.courts.includes(c.court) && c.start < o.window[1] && c.end > o.window[0])
        : courts.includes(c.court) && windows.some(([s, e]) => c.start < e && c.end > s));
      // 相同分页的库存不变时只持久化引用，仍保留每一次独立的观测时间。
      const key = event.pageNo + '/' + event.pageSize;
      const content = JSON.stringify(event.cells);
      const prior = this.previous.get(key);
      if (prior?.content === content) {
        event.sameAs = prior.at;
        delete event.cells;
      } else {
        this.previous.set(key, { content, at: event.received });
      }
    }
    return JSON.stringify(event);
  }

  private async flush() {
    let reporting = false;
    try {
      const file = this.base + '.jsonl';
      let separator = '';
      if (!this.initialized) {
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        if (this.queue[0]?.kind === 'plan' && this.queue[0].restored) {
          const existing = await fs.readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => {
            if (e.code === 'ENOENT') return '';
            throw e;
          });
          if (existing && !existing.endsWith('\n')) separator = '\n';
        }
      }
      while (this.queue.length) {
        reporting = false;
        const batch = this.queue.splice(0);
        const lines = batch.map(e => this.encode(e)).join('\n') + '\n';
        await fs.appendFile(file, separator + lines, { mode: 0o600 });
        separator = '';
        this.initialized = true;
        if (!this.ended && !batch.some(e => e.kind === 'plan')) continue;
        reporting = true;
        const events: ReplayEvent[] = [];
        for (const line of (await fs.readFile(file, 'utf8')).split('\n')) {
          if (!line) continue;
          try { events.push(JSON.parse(line)); } catch { /* 进程中断后的残行不影响其他记录 */ }
        }
        const tmp = this.base + '.md.tmp';
        await fs.writeFile(tmp, reviewSummary(events, true), { mode: 0o600 });
        await fs.rename(tmp, this.base + '.md');
      }
    } catch {
      this.failed = true;
      this.queue.length = 0;
      const message = reporting
        ? '复盘报告不可用，本批原始记录已写入，后续记录可能不完整'
        : '复盘不可用，事件写入失败，请检查复盘目录及磁盘空间';
      console.error(message);
      this.onFailure?.(message);
    } finally {
      this.flushing = false;
    }
  }
}
