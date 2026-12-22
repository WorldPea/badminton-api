import fs from 'node:fs';
import path from 'node:path';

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

/** 一个进程内的任务集合。子类初始化依赖后再调用 restore，恢复时可能立即开始执行。 */
export abstract class TaskSchedule<T extends ScheduledTask> {
  protected readonly tasks = new Map<string, T>();
  private running = new Set<string>();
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

  protected restore(): void {
    if (!fs.existsSync(this.tasksPath)) return;
    const raw = JSON.parse(fs.readFileSync(this.tasksPath, 'utf8')) as T[];
    if (!Array.isArray(raw)) throw new Error('任务文件格式错误，停止恢复');
    // 先校验并装入全部记录，恢复钩子可能同步写回整个文件。
    for (const task of raw) {
      if (!task?.id || !Array.isArray(task.logs) || this.tasks.has(task.id)) throw new Error('任务记录异常，停止恢复');
      this.tasks.set(task.id, task);
    }
    for (const task of this.tasks.values()) {
      if (this.alive(task) && this.recover(task)) this.launch(task);
    }
  }

  protected register(task: T): void {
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
    task.message = message;
  }

  cancel(id: string): T {
    const task = this.tasks.get(id);
    if (!task) throw new Error('没有这个任务');
    if (task.status === 'success' || task.status === 'failed') throw new Error('任务已结束');
    this.assertCancellable?.(task);
    task.status = 'cancelled';
    task.finishedAt = Date.now();
    this.onCancelled?.(task);
    this.note(task, '已手动取消');
    // 保留原有的两次写入，第二次发生在事件回调之后。
    this.save();
    return task;
  }

  /** 被取消、移除或替换的任务都不能继续。 */
  protected alive(task: T): boolean {
    return (task.status === 'waiting' || task.status === 'running') && this.tasks.get(task.id) === task;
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
    logs.push({ at: Date.now(), text });
    if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS);
    return logs;
  }

  protected note(task: T, text: string): void {
    this.appendLog(task.logs, text);
    if (this.tasks.has(task.id)) this.save();
    this.onEvent?.(`[${task.id}] ${text}`);
  }

  /** 先写临时文件再改名替换，避免进程中途退出留下半份文件。 */
  protected save(): void {
    fs.mkdirSync(path.dirname(this.tasksPath), { recursive: true });
    const tmp = `${this.tasksPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.list(), null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.tasksPath);
  }
}
