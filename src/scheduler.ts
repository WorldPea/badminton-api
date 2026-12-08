import fs from 'node:fs';
import path from 'node:path';
import type { Api } from './api.ts';
import { appendOrderLog, DATA_DIR, type AppConfig } from './config.ts';
import { fetchMatrix, pickSelection, placeOrder } from './domain.ts';
import type { Plan, Selection } from './select.ts';
import { epochOf, formatMs, money, sleep, waitUntil } from './util.ts';

/**
 * 定时抢场：到点在服务端自己跑，不依赖浏览器是否开着。
 * 任务落盘到 data/tasks.json，服务重启后会按 releaseAt 重新挂上。
 */

export type TaskStatus = 'waiting' | 'running' | 'success' | 'failed' | 'cancelled';

export type Task = {
  id: string;
  createdAt: number;
  date: string;
  plan: Plan;
  mobile: string;
  /** 开抢时刻（毫秒）；早于创建时间就立刻跑 */
  releaseAt: number;
  releaseText: string;
  /** false = 只探路不下单 */
  confirm: boolean;
  maxPrice: number;
  timeoutMs: number;
  intervalMs: number;
  status: TaskStatus;
  attempts: number;
  startedAt?: number;
  finishedAt?: number;
  orderId?: string;
  price?: number;
  message?: string;
  logs: { at: number; text: string }[];
};

const TASKS_PATH = path.join(DATA_DIR, 'tasks.json');
const MAX_LOGS = 60;

export type TaskInput = {
  date: string;
  plan: Plan;
  mobile: string;
  releaseAt: number;
  releaseText: string;
  confirm: boolean;
  maxPrice: number;
  timeoutMs?: number;
  intervalMs?: number;
  warnings?: string[];
};

export class Scheduler {
  private tasks = new Map<string, Task>();
  private running = new Set<string>();
  private getApi: () => { api: Api; config: AppConfig };
  private onEvent?: (text: string) => void;

  constructor(deps: { getApi: () => { api: Api; config: AppConfig }; onEvent?: (t: string) => void }) {
    this.getApi = deps.getApi;
    this.onEvent = deps.onEvent;
    this.load();
    for (const task of this.tasks.values()) {
      if (task.status === 'waiting' || task.status === 'running') this.launch(task);
    }
  }

  list(): Task[] {
    return [...this.tasks.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  create(input: TaskInput): Task {
    const task: Task = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      createdAt: Date.now(),
      date: input.date,
      plan: input.plan,
      mobile: input.mobile,
      releaseAt: input.releaseAt,
      releaseText: input.releaseText,
      confirm: input.confirm,
      maxPrice: input.maxPrice,
      timeoutMs: input.timeoutMs ?? 120_000,
      intervalMs: input.intervalMs ?? 300,
      status: 'waiting',
      attempts: 0,
      logs: [],
    };
    this.tasks.set(task.id, task);
    this.note(task, `任务创建：${task.date} ${task.plan.windows[0].join('-')}，${task.confirm ? '到点自动建单' : '只探路不下单'}`);
    for (const warning of input.warnings ?? []) this.note(task, `⚠ ${warning}`);
    this.save();
    this.launch(task);
    return task;
  }

  cancel(id: string): Task {
    const task = this.tasks.get(id);
    if (!task) throw new Error('没有这个任务');
    if (task.status === 'success' || task.status === 'failed') throw new Error('任务已结束');
    task.status = 'cancelled';
    task.finishedAt = Date.now();
    this.note(task, '已手动取消');
    this.save();
    return task;
  }

  remove(id: string): void {
    const task = this.tasks.get(id);
    if (!task) return;
    if (task.status === 'waiting' || task.status === 'running') {
      task.status = 'cancelled';
      task.finishedAt = Date.now();
      this.note(task, '已手动取消');
    }
    this.tasks.delete(id);
    this.save();
  }

  private launch(task: Task): void {
    if (this.running.has(task.id)) return;
    this.running.add(task.id);
    void this.run(task).finally(() => {
      this.running.delete(task.id);
      this.save();
    });
  }

  private async run(task: Task): Promise<void> {
    try {
      const { api, config } = this.getApi();

      if (task.releaseAt - Date.now() > 400) {
        this.note(task, `等待开售 ${formatMs(task.releaseAt, config.release.tzOffset)}（${Math.round((task.releaseAt - Date.now()) / 1000)}s）`);
        await waitUntil(task.releaseAt - 400);
      }

      task.status = 'running';
      task.startedAt = Date.now();
      this.note(task, '开抢');
      this.save();

      const deadline = Math.max(task.releaseAt, Date.now()) + task.timeoutMs;
      let selection: Selection | null = null;
      let lastRecords = [] as Awaited<ReturnType<typeof fetchMatrix>>;

      while (true) {
        task.attempts += 1;
        lastRecords = await fetchMatrix(api, config, task.date);
        selection = pickSelection(lastRecords, task.plan);
        if (selection || Date.now() >= deadline) break;
        if (task.attempts % 20 === 0) {
          this.note(task, `第 ${task.attempts} 次轮询，还没凑够 ${task.plan.courtsNeeded} 块场`);
        }
        await sleep(task.intervalMs);
      }

      if (!selection) {
        const onSale = lastRecords.some((c) => c.rowList.some((r) => r.inSell === 'AVALIABLE_FOR_SALE'));
        task.status = 'failed';
        task.finishedAt = Date.now();
        task.message = onSale
          ? `轮询 ${task.attempts} 次没凑够 ${task.plan.courtsNeeded} 块场`
          : `${task.date} 还没开售（检查释放天数与时刻）`;
        this.note(task, `失败：${task.message}`);
        return;
      }

      const cells = selection.plans.flatMap((p) => p.cells);
      const total = cells.reduce((sum, c) => sum + c.price, 0);
      this.note(
        task,
        `命中 ${selection.window.join('-')}：${selection.plans.map((p) => p.court).join('/')}，合计 ${money(total)}（第 ${task.attempts} 次）`,
      );

      if (total > task.maxPrice) {
        task.status = 'failed';
        task.finishedAt = Date.now();
        task.message = `合计 ${money(total)} 超过上限 ${money(task.maxPrice)}，未下单`;
        this.note(task, `失败：${task.message}`);
        return;
      }

      if (!task.confirm) {
        task.status = 'success';
        task.finishedAt = Date.now();
        task.message = `命中但未下单（只探路），合计 ${money(total)}`;
        this.note(task, task.message);
        return;
      }

      const placed = await placeOrder(api, config, {
        date: task.date,
        cells,
        mobile: task.mobile,
        onStep: (text) => this.note(task, text),
      });

      task.orderId = placed.order.orderId;
      task.price = placed.order.price;
      task.status = 'success';
      task.finishedAt = Date.now();
      task.message = `建单 ${placed.order.orderId}，${money(placed.order.price)}`;
      this.note(task, `${task.message}；请在 ${formatMs(placed.cancelAt, config.release.tzOffset)} 前支付`);

      appendOrderLog({
        date: task.date,
        orderId: placed.order.orderId,
        status: placed.order.status,
        price: placed.order.price,
        window: selection.window,
        courts: selection.plans.map((p) => p.court),
        reserveIds: placed.payload.reserveIds,
        via: 'scheduler',
        taskId: task.id,
      });
    } catch (error) {
      task.status = 'failed';
      task.finishedAt = Date.now();
      task.message = (error as Error).message;
      this.note(task, `出错：${task.message}`);
    }
  }

  private note(task: Task, text: string): void {
    task.logs.push({ at: Date.now(), text });
    if (task.logs.length > MAX_LOGS) task.logs.splice(0, task.logs.length - MAX_LOGS);
    this.save();
    this.onEvent?.(`[${task.id}] ${text}`);
  }

  private load(): void {
    if (!fs.existsSync(TASKS_PATH)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(TASKS_PATH, 'utf8')) as Task[];
      for (const task of raw) this.tasks.set(task.id, task);
    } catch {
      /* 坏文件就当没有 */
    }
  }

  private save(): void {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(TASKS_PATH, JSON.stringify(this.list(), null, 2) + '\n', { mode: 0o600 });
  }
}

export function releaseEpoch(date: string, daysBefore: number, at: string, tz = '+08:00'): number {
  const d = new Date(`${date}T00:00:00${tz}`);
  d.setUTCDate(d.getUTCDate() - daysBefore);
  const releaseDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(d);
  return epochOf(releaseDate, at, tz);
}
