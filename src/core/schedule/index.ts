import fs from 'node:fs';
import path from 'node:path';
import { redact } from '../diagnostics.ts';

export type TaskStatus = 'waiting' | 'running' | 'success' | 'failed' | 'cancelled';

export type ScheduledTask = {
  id: string;
  createdAt: number;
  status: TaskStatus;
  startedAt?: number;
  finishedAt?: number;
  message?: string;
  logs: { at: number; text: string }[];
};

type ScheduleDeps = {
  tasksPath: string;
  onEvent?: (text: string) => void;
  sleep: (ms: number) => Promise<void>;
  waitUntil: (epochMs: number) => Promise<void>;
};

const MAX_LOGS = 60;
const CANCEL_CHECK_MS = 500;
const CANCEL_UNCONFIRMED = '取消未确认，本次运行已停止。请检查存储后重试取消，确认前不要重启服务或重新挂任务。';

/** 一个进程内的任务集合。子类初始化依赖后再调用 restore，恢复时可能立即开始执行。 */
export abstract class TaskSchedule<T extends ScheduledTask> {
  protected readonly tasks = new Map<string, T>();
  private running = new Set<string>();
  private stopped = false;
  private unsaved = false;
  private tasksPath: string;
  private onEvent?: ScheduleDeps['onEvent'];
  private sleep: ScheduleDeps['sleep'];
  private waitUntil: ScheduleDeps['waitUntil'];

  protected constructor(deps: ScheduleDeps) {
    this.tasksPath = deps.tasksPath;
    this.onEvent = deps.onEvent;
    this.sleep = deps.sleep;
    this.waitUntil = deps.waitUntil;
  }

  /** 返回 true 才重新启动，否则由执行器处理恢复时的终态。 */
  protected abstract recover(task: T): boolean;
  protected abstract run(task: T): Promise<void>;
  protected abstract onRunError(task: T, error: unknown): void;
  protected afterRun?(task: T): void;
  protected assertCancellable?(task: T): void;
  protected onCancelled?(task: T): void;

  list(): T[] {
    return [...this.tasks.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  protected restore(resume = true): void {
    if (!fs.existsSync(this.tasksPath)) return;
    let raw: T[];
    try { raw = JSON.parse(fs.readFileSync(this.tasksPath, 'utf8')); }
    catch { throw new Error('任务文件读取失败，停止恢复'); }
    if (!Array.isArray(raw)) throw new Error('任务文件格式错误，停止恢复');
    // 先校验并装入全部记录，恢复钩子可能同步写回整个文件。
    for (const task of raw) {
      if (!task?.id || !Array.isArray(task.logs) || this.tasks.has(task.id)) throw new Error('任务记录异常，停止恢复');
      this.tasks.set(task.id, task);
    }
    if (!resume) return;
    for (const task of this.tasks.values()) {
      if (this.alive(task) && this.recover(task)) this.launch(task);
    }
  }

  protected register(task: T): void {
    if (this.stopped) throw new Error('正在停止调度，未新增任务');
    this.tasks.set(task.id, task);
    try {
      this.save();
    } catch (error) {
      this.tasks.delete(task.id);
      throw error;
    }
  }

  protected launch(task: T): void {
    if (this.running.has(task.id)) return;
    this.running.add(task.id);
    void this.run(task).finally(() => {
      this.running.delete(task.id);
      this.afterRun?.(task);
    }).catch(error => this.onRunError(task, error));
  }

  protected markRunning(task: T): void {
    task.status = 'running';
    task.startedAt = Date.now();
  }

  protected setResult(task: T, status: 'success' | 'failed', message: string): void {
    task.status = status;
    task.finishedAt = Date.now();
    task.message = redact(message);
  }

  protected cancelUnconfirmed(task: T): boolean {
    return task.status === 'failed' && task.message === CANCEL_UNCONFIRMED;
  }

  /** 停止启动或推进任务，不把等待中的任务标成已取消。 */
  stop(): void {
    this.stopped = true;
  }

  canRelease(): boolean {
    return !this.unsaved && !this.list().some(t => this.cancelUnconfirmed(t));
  }

  /** 替换文件后也可能抛错。只以正式文件中本次取消的记录为准。 */
  private savedCancellation(task: T): boolean {
    try {
      const saved = JSON.parse(fs.readFileSync(this.tasksPath, 'utf8')) as T[];
      const matches = saved.filter(t => t.id === task.id);
      return matches.length === 1 && matches[0].createdAt === task.createdAt &&
        matches[0].status === 'cancelled' && matches[0].finishedAt === task.finishedAt;
    } catch {
      return false;
    }
  }

  cancel(id: string): T {
    const task = this.tasks.get(id);
    if (!task) throw new Error('没有这个任务');
    const retry = this.cancelUnconfirmed(task);
    if (task.status === 'success' || (task.status === 'failed' && !retry)) throw new Error('任务已结束');
    this.assertCancellable?.(task);
    if (task.status === 'cancelled') return task;
    if (retry) delete task.message;
    const logs = task.logs;
    const text = '已手动取消';
    task.status = 'cancelled';
    task.finishedAt = Date.now();
    task.logs = this.appendLog([...logs], text);
    try {
      // 保留原有两次写入，确认落盘后再发布成功事件和复盘。
      this.save();
      this.save();
    } catch {
      if (!this.savedCancellation(task)) {
        // 不能回滚为活动任务，否则等待中的执行器可能继续建单。
        task.logs = logs;
        this.setResult(task, 'failed', CANCEL_UNCONFIRMED);
        throw new Error(CANCEL_UNCONFIRMED);
      }
      this.unsaved = false;
    }
    this.onCancelled?.(task);
    this.onEvent?.(`[${redact(task.id)}] ${text}`);
    return task;
  }

  /** 被取消、移除或替换的任务都不能继续。 */
  protected alive(task: T): boolean {
    return !this.stopped && (task.status === 'waiting' || task.status === 'running') && this.tasks.get(task.id) === task;
  }

  /** 分段等待并检查取消，最后一秒交给原有的精确等待函数。 */
  protected async sleepUntil(task: T, epochMs: number): Promise<boolean> {
    while (epochMs - Date.now() > 1000) {
      await this.sleep(Math.min(CANCEL_CHECK_MS, epochMs - Date.now() - 1000));
      if (!this.alive(task)) return false;
    }
    await this.waitUntil(epochMs);
    return this.alive(task);
  }

  protected appendLog(logs: ScheduledTask['logs'], text: string): ScheduledTask['logs'] {
    logs.push({ at: Date.now(), text: redact(text) });
    if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS);
    return logs;
  }

  protected note(task: T, text: string): void {
    // 取消后的迟到回包不再追加日志，也不能借此重写任务文件。
    if (task.status === 'cancelled' || this.cancelUnconfirmed(task)) return;
    this.appendLog(task.logs, text);
    if (this.tasks.has(task.id)) this.save();
    this.onEvent?.(`[${redact(task.id)}] ${task.logs.at(-1)!.text}`);
  }

  /** 先写临时文件再改名替换，避免进程中途退出留下半份文件。 */
  protected save(): void {
    this.unsaved = true;
    fs.mkdirSync(path.dirname(this.tasksPath), { recursive: true });
    const tmp = `${this.tasksPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.list(), null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.tasksPath);
    this.unsaved = false;
  }
}
