import type { OrderInfo } from './src/api.ts';
import type { AppConfig } from './src/config.ts';
import type { Scheduler } from './src/scheduler.ts';

// tasks.js 是传统浏览器脚本。下列声明只描述它从 app.js 读取的全局对象和接口。
declare global {
  type PageTask = Omit<ReturnType<Scheduler['view']>[number], 'accountKey' | 'mobile'>;
  type TaskList = { tasks: PageTask[]; now: number; tzOffset: string };
  type TaskUI = {
    courtsOpen?: boolean;
    logsOpen?: boolean;
    pinned?: boolean;
    seenAt?: number;
    filter?: 'all' | 'events';
    confirmAt?: number;
  };
  const state: {
    serverOffset?: number;
    tz?: string;
    config: Pick<AppConfig, 'release'> | null;
    mode: 'now' | 'schedule' | 'watch';
    tasks?: PageTask[];
    orderLive: Map<string, { order: OrderInfo }>;
    foldOpen: { tasks: boolean };
    taskUI?: Record<string, TaskUI>;
    tasksSeq: number;
    tasksFail?: number;
    tasksSyncedAt?: number;
    taskGen?: number;
    taskTimer?: ReturnType<typeof setTimeout>;
  };
  function $(id: string): HTMLElement;
  function toast(message: string): void;
  function money(cents?: number): string;
  function weekday(date: string): string;
  function isTerminalOrder(order: OrderInfo): boolean;
  function liveStatus(order: OrderInfo): { text: string; tone: string };
  function orderDetail(order: OrderInfo): string[];
  function queryOrder(id: string): Promise<OrderInfo | null>;
  function showLiveStatus(order: OrderInfo): void;
  function api(path: '/api/tasks'): Promise<TaskList>;
  function api(path: '/api/task/cancel', options: { method: 'POST'; body: string }): Promise<{ task: PageTask }>;
  function api(path: '/api/task/remove', options: { method: 'POST'; body: string }): Promise<{ ok: true }>;
}
