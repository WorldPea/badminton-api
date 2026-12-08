import fs from 'node:fs';
import path from 'node:path';
import type { Api } from './api.ts';
import { appendOrderLog, DATA_DIR, type AppConfig } from './config.ts';
import { BURST_WINDOW_MS, grab, OrderUnknownError, POLL_LEAD_MS } from './domain.ts';
import type { Plan } from './select.ts';
import { formatMs, money, notify, sleep, waitUntil } from './util.ts';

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
  /** true = 极速模式：跳过 3 项前置校验直接建单，并在开售前后 5 秒以 150ms 高频轮询 */
  fast?: boolean;
  maxPrice: number;
  timeoutMs: number;
  intervalMs: number;
  status: TaskStatus;
  attempts: number;
  startedAt?: number;
  /** 建单请求发出的时刻；有这个值说明服务端可能已经建单，不能再跑 */
  creatingAt?: number;
  finishedAt?: number;
  orderId?: string;
  price?: number;
  message?: string;
  logs: { at: number; text: string }[];
};

const TASKS_PATH = path.join(DATA_DIR, 'tasks.json');
const MAX_LOGS = 60;
/** 开售前多久预检登录态；离开售太近就不预检了，直接靠轮询 */
const PREFLIGHT_LEAD_MS = 5 * 60_000;
const PREFLIGHT_RETRY_MS = 30_000;
const PREFLIGHT_MIN_LEAD_MS = 60_000;
/** 开售前几秒热连接并刷鲜 MTOP 令牌 c，避免首次轮询吃冷握手延迟 */
const WARMUP_LEAD_MS = 5_000;
const WARMUP_MIN_LEAD_MS = 10_000;
/** 等待期间多久检查一次任务是否被取消 */
const CANCEL_CHECK_MS = 500;

export type TaskInput = {
  date: string;
  plan: Plan;
  mobile: string;
  releaseAt: number;
  releaseText: string;
  confirm: boolean;
  fast?: boolean;
  maxPrice: number;
  timeoutMs?: number;
  intervalMs?: number;
  warnings?: string[];
};

export type SchedulerDeps = {
  /** 每次调用都重新读登录态和配置 */
  getApi: () => { api: Api; config: AppConfig };
  onEvent?: (text: string) => void;
  notify?: (title: string, text: string) => void;
  tasksPath?: string;
};

export class Scheduler {
  private tasks = new Map<string, Task>();
  private running = new Set<string>();
  private getApi: SchedulerDeps['getApi'];
  private onEvent?: (text: string) => void;
  private notify: (title: string, text: string) => void;
  private tasksPath: string;

  constructor(deps: SchedulerDeps) {
    this.getApi = deps.getApi;
    this.onEvent = deps.onEvent;
    this.notify = deps.notify ?? notify;
    this.tasksPath = deps.tasksPath ?? TASKS_PATH;
    this.load();
    for (const task of this.tasks.values()) {
      if (task.status !== 'waiting' && task.status !== 'running') continue;
      if (task.creatingAt) {
        this.finish(task, 'failed', '服务重启时建单结果未知，请到小程序「我的 → 场馆订单」核对');
        this.notify('建单结果未知', `${task.date} 的抢场任务在建单时服务被重启，请到小程序核对`);
      } else if (Date.now() > task.releaseAt + task.timeoutMs) {
        this.finish(task, 'failed', `服务停机错过了开抢窗口（${task.releaseText}）`);
      } else {
        this.launch(task);
      }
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
      fast: Boolean(input.fast),
      maxPrice: input.maxPrice,
      timeoutMs: input.timeoutMs ?? 120_000,
      intervalMs: input.intervalMs ?? 300,
      status: 'waiting',
      attempts: 0,
      logs: [],
    };
    this.tasks.set(task.id, task);
    this.note(
      task,
      `任务创建：${task.date} ${task.plan.windows[0].join('-')}，${task.confirm ? '到点自动建单' : '只探路不下单'}${task.fast ? '（极速模式）' : ''}`,
    );
    for (const warning of input.warnings ?? []) this.note(task, `⚠ ${warning}`);
    this.save();
    this.launch(task);
    return task;
  }

  cancel(id: string): Task {
    const task = this.tasks.get(id);
    if (!task) throw new Error('没有这个任务');
    if (task.status === 'success' || task.status === 'failed') throw new Error('任务已结束');
    if (task.creatingAt) throw new Error('建单请求已经发出，没法取消；等结果出来再到小程序处理');
    task.status = 'cancelled';
    task.finishedAt = Date.now();
    this.note(task, '已手动取消');
    this.save();
    return task;
  }

  remove(id: string): void {
    const task = this.tasks.get(id);
    if (!task) return;
    if (task.status === 'waiting' || task.status === 'running') this.cancel(id);
    this.tasks.delete(id);
    this.save();
  }

  /** 任务还该不该继续：被取消或被移除都算停 */
  private alive(task: Task): boolean {
    return task.status !== 'cancelled' && this.tasks.get(task.id) === task;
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
      if (!(await this.prepare(task))) return;

      // 登录态和配置在开抢前一刻才读，等待期间重新导入的登录态能用上
      const { api, config } = this.getApi();
      task.status = 'running';
      task.startedAt = Date.now();
      this.note(task, '开抢');

      const window = task.plan.windows[0].join('-');
      const result = await grab(api, config, {
        date: task.date,
        plan: task.plan,
        deadline: Math.max(task.releaseAt, Date.now()) + task.timeoutMs,
        intervalMs: task.intervalMs,
        maxPrice: task.maxPrice,
        confirm: task.confirm,
        fast: Boolean(task.fast),
        burstUntil: task.fast ? task.releaseAt + BURST_WINDOW_MS : undefined,
        mobile: task.mobile,
        log: (text) => this.note(task, text),
        isAlive: () => this.alive(task),
        beforeCreate: () => {
          task.creatingAt = Date.now();
          this.save();
        },
        onSlotTaken: () => {
          if (task.creatingAt) {
            task.creatingAt = undefined;
            this.save();
          }
        },
        onHit: (selection, attempts) => {
          task.attempts = attempts;
          this.note(
            task,
            `命中 ${selection.window.join('-')}：${selection.plans.map((p) => p.court).join('/')}，合计 ${money(selection.totalPrice)}（第 ${attempts} 次）`,
          );
        },
      });
      task.attempts = result.attempts;
      if (!this.alive(task)) return;

      switch (result.kind) {
        case 'cancelled':
          return;
        case 'not-on-sale':
          this.finish(task, 'failed', `${task.date} 还没开售（检查释放天数与时刻）`);
          return;
        case 'not-enough':
          this.finish(task, 'failed', `轮询 ${result.attempts} 次没凑够 ${task.plan.courtsNeeded} 块场`);
          return;
        case 'over-price':
          this.finish(task, 'failed', `合计 ${money(result.selection.totalPrice)} 超过上限 ${money(task.maxPrice)}，未下单`);
          return;
        case 'dry-run':
          this.finish(task, 'success', `命中但未下单（只探路），合计 ${money(result.selection.totalPrice)}`);
          return;
        case 'ordered': {
          const { placed, selection } = result;
          task.orderId = placed.order.orderId;
          task.price = placed.order.price;
          this.finish(task, 'success', `建单 ${placed.order.orderId}，${money(placed.order.price)}`);
          this.note(task, `请在 ${formatMs(placed.cancelAt, config.release.tzOffset)} 前支付`);
          this.notify('建单成功', `${task.date} ${window} ${money(placed.order.price)}，15 分钟内去小程序支付`);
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
          return;
        }
      }
    } catch (error) {
      if (!this.alive(task)) return;
      const message = (error as Error).message;
      this.finish(task, 'failed', message);
      if (error instanceof OrderUnknownError) this.notify('建单结果未知', message);
    }
  }

  /** 等到开抢（含开售前预检与开抢前 5 秒连接预热）；中途被取消返回 false */
  private async prepare(task: Task): Promise<boolean> {
    const startAt = task.releaseAt - POLL_LEAD_MS;
    if (startAt <= Date.now()) return this.alive(task);

    this.note(task, `等待开售 ${task.releaseText}（${Math.round((task.releaseAt - Date.now()) / 1000)}s）`);

    if (task.releaseAt - Date.now() > PREFLIGHT_MIN_LEAD_MS) {
      if (!(await this.sleepUntil(task, task.releaseAt - PREFLIGHT_LEAD_MS))) return false;
      let notified = false;
      while (!(await this.preflight(task, !notified))) {
        notified = true;
        if (task.releaseAt - Date.now() < PREFLIGHT_RETRY_MS + 10_000) break;
        if (!(await this.sleepUntil(task, Date.now() + PREFLIGHT_RETRY_MS))) return false;
      }
    }

    if (task.releaseAt - Date.now() > WARMUP_MIN_LEAD_MS) {
      if (!(await this.sleepUntil(task, task.releaseAt - WARMUP_LEAD_MS))) return false;
      await this.warmup(task);
    }

    return this.sleepUntil(task, startAt);
  }

  /** 开抢前几秒打一次轻请求，把 HTTPS keep-alive 连接热好并刷新 c 令牌；失败不终止任务 */
  private async warmup(task: Task): Promise<void> {
    try {
      const { api, config } = this.getApi();
      const started = Date.now();
      await api.stadiumDetail(config.stadiumId);
      this.note(task, `连接预热完成（${Date.now() - started}ms）`);
    } catch (error) {
      this.note(task, `连接预热失败：${(error as Error).message}（继续准点开抢）`);
    }
  }

  /** 用一个轻接口验证登录态；失败只提醒，不终止任务，留时间重新抓 token */
  private async preflight(task: Task, shouldNotify: boolean): Promise<boolean> {
    try {
      const { api, config } = this.getApi();
      const started = Date.now();
      await api.stadiumDetail(config.stadiumId);
      this.note(task, `预检通过：登录态有效（${Date.now() - started}ms）`);
      return true;
    } catch (error) {
      const message = (error as Error).message;
      this.note(task, `预检失败：${message}；${PREFLIGHT_RETRY_MS / 1000} 秒后再试`);
      if (shouldNotify) {
        this.notify('抢场预检失败', `${task.date} ${task.plan.windows[0].join('-')}：${message}`);
      }
      return false;
    }
  }

  /** 分段睡到某个时刻，每段醒来看一眼任务是否被取消；最后一秒精确等待 */
  private async sleepUntil(task: Task, epochMs: number): Promise<boolean> {
    while (epochMs - Date.now() > 1000) {
      await sleep(Math.min(CANCEL_CHECK_MS, epochMs - Date.now() - 1000));
      if (!this.alive(task)) return false;
    }
    await waitUntil(epochMs);
    return this.alive(task);
  }

  private finish(task: Task, status: 'success' | 'failed', message: string): void {
    task.status = status;
    task.finishedAt = Date.now();
    task.message = message;
    this.note(task, status === 'failed' ? `失败：${message}` : message);
  }

  private note(task: Task, text: string): void {
    task.logs.push({ at: Date.now(), text });
    if (task.logs.length > MAX_LOGS) task.logs.splice(0, task.logs.length - MAX_LOGS);
    this.save();
    this.onEvent?.(`[${task.id}] ${text}`);
  }

  private load(): void {
    if (!fs.existsSync(this.tasksPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.tasksPath, 'utf8')) as Task[];
      for (const task of raw) this.tasks.set(task.id, task);
    } catch {
      /* 坏文件就当没有 */
    }
  }

  /** 先写临时文件再改名替换：进程中途被杀也不会留下写了一半的 tasks.json */
  private save(): void {
    fs.mkdirSync(path.dirname(this.tasksPath), { recursive: true });
    const tmp = `${this.tasksPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.list(), null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.tasksPath);
  }
}
