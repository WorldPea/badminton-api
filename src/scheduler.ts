import fs from 'node:fs';
import path from 'node:path';
import type { Api } from './api.ts';
import { appendOrderLog, DATA_DIR, type AppConfig } from './config.ts';
import { mtopPool, serverClock, type ServerClock } from './clock.ts';
import {
  BURST_WINDOW_MS,
  currentAccount,
  grab,
  orderNotice,
  OrderUnknownError,
  payByCard,
  paymentNote,
  POLL_LEAD_MS,
  WATCH_SLOW_INTERVAL_MS,
  watchHotFrom,
  type GrabResult,
  type PlacedOrder,
} from './domain.ts';
import { LoginExpiredError } from './mtop.ts';
import type { Plan, Selection } from './select.ts';
import { fireChain, prearm, selectionOf, shotsText, type SnipeCandidate } from './snipe.ts';
import { formatMs, money, notify, sleep, waitUntil } from './util.ts';

/**
 * 定时抢场与捡漏：在服务端自己跑，不依赖浏览器是否开着。
 * 任务落盘到 data/tasks.json，服务重启后定时抢场按 releaseAt、捡漏按 until 重新挂上。
 */

export type TaskStatus = 'waiting' | 'running' | 'success' | 'failed' | 'cancelled';

export type Task = {
  id: string;
  createdAt: number;
  date: string;
  plan: Plan;
  mobile: string;
  /** 任务模式：缺省视为 'release'（老 tasks.json 兼容）；watch = 捡漏，创建后立即低频轮询到 until */
  mode?: 'release' | 'watch';
  /** 捡漏截止时刻（毫秒）；重启后也不会往后推 */
  until?: number;
  /** 捡漏：每个窗口在自己开场前这么多毫秒停止捡（多窗口时各停在各自的全额退款线） */
  cutoffBeforeStartMs?: number;
  /** 捡漏：截止按时段最后 1 小时的开场算（周六日），否则按时段开场算；见 util.ts watchAnchorMs */
  cutoffFromLastHour?: boolean;
  /** 开抢时刻（毫秒）；早于创建时间就立刻跑；捡漏任务 = 创建时刻 */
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
  /** 捡漏：登录态失效暂停中，等待重新导入（npm run token） */
  loginPaused?: boolean;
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
/** 捡漏每次查询的流水只留最近这么多条，放内存不落盘（每 10 秒一条，写进 logs 会挤掉事件日志） */
const MAX_POLLS = 30;
/** 开售前多久预检登录态；离开售太近就不预检了，直接靠轮询 */
const PREFLIGHT_LEAD_MS = 5 * 60_000;
const PREFLIGHT_RETRY_MS = 30_000;
const PREFLIGHT_MIN_LEAD_MS = 60_000;
/** 开售前几秒热连接并刷鲜 MTOP 令牌 c，避免首次轮询吃冷握手延迟 */
const WARMUP_LEAD_MS = 5_000;
const WARMUP_MIN_LEAD_MS = 10_000;
/** 等待期间多久检查一次任务是否被取消 */
const CANCEL_CHECK_MS = 500;
/** 捡漏暂停后多久验证一次登录态是否恢复 */
const LOGIN_RETRY_MS = 30_000;
/** 准点狙击：离开售不足这么久就来不及备单校时，直接走轮询 */
const SNIPE_MIN_LEAD_MS = 2 * 60_000;
/** 开售前 90 秒备单（读矩阵、算折扣），60 秒精校时并开始保活连接，15 秒复核（与精校样本合并） */
const PREARM_LEAD_MS = 90_000;
const CALIBRATE_LEAD_MS = 60_000;
const FINAL_LEAD_MS = 15_000;
/** 一次狙击最多发几张建单、补枪到开售后几秒为止 */
const SNIPE_MAX_SHOTS = 10;
const SNIPE_WINDOW_MS = 5_000;

export type TaskInput = {
  date: string;
  plan: Plan;
  mobile: string;
  mode?: 'release' | 'watch';
  /** 捡漏截止时刻（毫秒），watch 必传 */
  until?: number;
  cutoffBeforeStartMs?: number;
  cutoffFromLastHour?: boolean;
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
  /** 捡漏暂停后验证登录态的间隔（单测可注入），缺省 30 秒 */
  loginRetryMs?: number;
  /** 捡漏低频阶段的间隔，0 = 不分阶段（单测用） */
  watchSlowIntervalMs?: number;
  /** 准点狙击用的服务器时钟与连接保活（单测可注入） */
  clock?: Pick<ServerClock, 'calibrate' | 'now' | 'waitUntil' | 'rtt'>;
  keepWarm?: (untilMs: number) => void;
};

export class Scheduler {
  private tasks = new Map<string, Task>();
  private polls = new Map<string, { at: number; text: string }[]>();
  private running = new Set<string>();
  private getApi: SchedulerDeps['getApi'];
  private onEvent?: (text: string) => void;
  private notify: (title: string, text: string) => void;
  private tasksPath: string;
  private loginRetryMs: number;
  private watchSlowIntervalMs: number;
  private clock: NonNullable<SchedulerDeps['clock']>;
  private keepWarm: NonNullable<SchedulerDeps['keepWarm']>;

  constructor(deps: SchedulerDeps) {
    this.getApi = deps.getApi;
    this.onEvent = deps.onEvent;
    this.notify = deps.notify ?? notify;
    this.tasksPath = deps.tasksPath ?? TASKS_PATH;
    this.loginRetryMs = deps.loginRetryMs ?? LOGIN_RETRY_MS;
    this.watchSlowIntervalMs = deps.watchSlowIntervalMs ?? WATCH_SLOW_INTERVAL_MS;
    this.clock = deps.clock ?? serverClock;
    this.keepWarm = deps.keepWarm ?? ((until) => mtopPool.keepWarm(1000, until));
    this.load();
    for (const task of this.tasks.values()) {
      if (task.status !== 'waiting' && task.status !== 'running') continue;
      if (task.creatingAt) {
        this.finish(task, 'failed', '服务重启时建单结果未知，请到小程序「我的 → 场馆订单」核对');
        this.notify('建单结果未知', `${task.date} 的抢场任务在建单时服务被重启，请到小程序核对`);
      } else if (task.mode === 'watch') {
        // 捡漏以 until 判断是否已错过，截止时间不随重启后移
        if (Date.now() > (task.until ?? 0)) {
          this.finish(task, 'failed', `服务停机错过了捡漏截止时刻（${task.releaseText}）`);
        } else {
          task.loginPaused = false;
          this.launch(task);
        }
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

  /** 给网页的任务列表：捡漏任务带上内存里的查询流水 polls（不写进 tasks.json） */
  view(): (Task & { polls?: { at: number; text: string }[] })[] {
    return this.list().map((task) => {
      const polls = this.polls.get(task.id);
      return polls ? { ...task, polls } : task;
    });
  }

  create(input: TaskInput): Task {
    const watch = input.mode === 'watch';
    const task: Task = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      createdAt: Date.now(),
      date: input.date,
      plan: input.plan,
      mobile: input.mobile,
      mode: watch ? 'watch' : 'release',
      until: watch ? input.until : undefined,
      cutoffBeforeStartMs: watch ? input.cutoffBeforeStartMs : undefined,
      cutoffFromLastHour: watch ? input.cutoffFromLastHour : undefined,
      releaseAt: input.releaseAt,
      releaseText: input.releaseText,
      confirm: input.confirm,
      // 极速模式对捡漏不可用
      fast: watch ? false : Boolean(input.fast),
      maxPrice: input.maxPrice,
      timeoutMs: input.timeoutMs ?? 120_000,
      intervalMs: input.intervalMs ?? (watch ? 10_000 : 300),
      status: 'waiting',
      attempts: 0,
      logs: [],
    };
    this.tasks.set(task.id, task);
    this.note(
      task,
      `任务创建：${task.date} ${windowsText(task.plan)}，${
        watch
          ? `捡漏${task.confirm ? '（命中自动建单）' : '（只探路不下单）'}`
          : task.confirm ? '到点自动建单' : '只探路不下单'
      }${task.fast ? '（极速模式）' : ''}`,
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
    this.polls.delete(id);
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
      // 极速定时抢场先打准点狙击；没打中（候选全被订走等）再落到下面的轮询兜底
      if (this.canSnipe(task) && (await this.runSnipe(task))) return;
      // 捡漏 releaseAt = 创建时刻，prepare() 会直接返回，跳过开售前预检与预热
      if (!(await this.prepare(task))) return;

      const watch = task.mode === 'watch';
      task.status = 'running';
      task.startedAt = Date.now();
      this.note(task, watch ? '开始捡漏' : '开抢');

      const outcome = await this.grabWithPause(task, watch);
      if (!outcome || !this.alive(task)) return;
      const { result, config, api } = outcome;
      task.attempts = result.attempts;

      switch (result.kind) {
        case 'cancelled':
          return;
        case 'already-booked':
          this.finish(task, 'success', '该时段已有你的订单，停止捡漏');
          return;
        case 'all-started':
          this.finish(task, 'failed', '目标时段都已开始');
          return;
        case 'not-on-sale':
          this.finish(
            task,
            'failed',
            watch ? '截止前没捡到（目标日期还没开售）' : `${task.date} 还没开售（检查释放天数与时刻）`,
          );
          return;
        case 'not-enough':
          this.finish(
            task,
            'failed',
            watch
              ? `截止前没捡到（轮询 ${result.attempts} 次）`
              : `轮询 ${result.attempts} 次没凑够 ${task.plan.courtsNeeded} 块场`,
          );
          return;
        case 'over-price':
          this.finish(task, 'failed', `合计 ${money(result.selection.totalPrice)} 超过上限 ${money(task.maxPrice)}，未下单`);
          return;
        case 'dry-run':
          this.finish(task, 'success', `命中但未下单（只探路），合计 ${money(result.selection.totalPrice)}`);
          return;
        case 'ordered':
          await this.onOrdered(task, result.selection, result.placed, config, api, watch ? 'watch' : 'scheduler');
          return;
      }
    } catch (error) {
      if (!this.alive(task)) return;
      const message = (error as Error).message;
      this.finish(task, 'failed', message);
      if (error instanceof OrderUnknownError) this.notify('建单结果未知', message);
    }
  }

  /** 建单成功后的收尾：任务置成功、通知、写订单记录 */
  private async onOrdered(
    task: Task,
    selection: Selection,
    placed: PlacedOrder,
    config: AppConfig,
    api: Api,
    via: string,
  ): Promise<void> {
    task.orderId = placed.order.orderId;
    task.price = placed.order.price;
    this.finish(task, 'success', `建单 ${placed.order.orderId}，${money(placed.order.price)}`);
    const deadline = formatMs(placed.cancelAt, config.release.tzOffset);
    this.note(task, paymentNote(placed, deadline));
    const notice = orderNotice(task.date, selection, placed, deadline);
    this.notify(notice.title, notice.text);
    appendOrderLog({
      date: task.date,
      orderId: placed.order.orderId,
      status: placed.cardPay?.paid ? 'PAID' : placed.order.status,
      cardPay: placed.cardPay,
      price: placed.order.price,
      window: selection.window,
      courts: selection.plans.map((p) => p.court),
      reserveIds: placed.payload.reserveIds,
      via,
      taskId: task.id,
      account: await currentAccount(api),
    });
  }

  /** 准点狙击只用于：极速定时抢场、真下单、每次 1 块场、离开售还够时间备单校时 */
  private canSnipe(task: Task): boolean {
    return (
      task.mode !== 'watch' &&
      Boolean(task.fast) &&
      task.confirm &&
      task.plan.courtsNeeded === 1 &&
      task.releaseAt - Date.now() >= SNIPE_MIN_LEAD_MS
    );
  }

  /**
   * 准点狙击（见 snipe.ts）：T-5 分钟预检登录态 → T-90 秒备单 → T-60 秒精校时并保活连接 → T-15 秒复核（合并样本）
   * → 第一发按服务器时间在开售后约一个往返到达 → 按返回逐发补枪。
   * 返回 true = 任务已有结论（成功 / 结果未知 / 取消）；false = 没打中，交给轮询兜底。
   */
  private async runSnipe(task: Task): Promise<boolean> {
    const T = task.releaseAt;
    this.note(task, `等待开售 ${task.releaseText}（准点狙击）`);
    if (!(await this.sleepUntil(task, T - PREFLIGHT_LEAD_MS))) return true;
    if (!(await this.preflightLoop(task))) return true;

    if (!(await this.sleepUntil(task, T - PREARM_LEAD_MS))) return true;
    let candidates: SnipeCandidate[];
    try {
      const { api, config } = this.getApi();
      candidates = await prearm(api, config, task.date, task.plan, (t) => this.note(task, t));
    } catch (error) {
      this.note(task, `开售前备单失败：${(error as Error).message}，改用轮询`);
      return false;
    }
    if (!candidates.length) {
      this.note(task, '开售前没有能抢的候选（目标场库存都是 0），改用轮询');
      return false;
    }
    this.note(
      task,
      `备单：${candidates.map((c) => `${c.court}（${c.card ? `卡后 ${money(c.card.discountedPrice)}` : `原价 ${money(c.cells.reduce((n, x) => n + x.price, 0))}`}）`).join(' › ')}`,
    );

    if (!(await this.sleepUntil(task, T - CALIBRATE_LEAD_MS))) return true;
    await this.calibrate(task, 12, '校时');
    // 校时后立刻保活：12-11 复核前连接闲置了 45 秒
    this.keepWarm(T + SNIPE_WINDOW_MS);
    if (!(await this.sleepUntil(task, T - FINAL_LEAD_MS))) return true;
    await this.calibrate(task, 4, '复核校时', true);

    const { api, config } = this.getApi();
    const margin = config.snipeMarginMs ?? Math.max(5, Math.ceil(this.clock.rtt));
    const sendAt = T + margin - this.clock.rtt / 2;
    task.status = 'running';
    task.startedAt = Date.now();
    // 开售前就落盘「建单中」：狙击期间服务重启，重启后按结果未知处理，不会再打一遍
    task.creatingAt = Date.now();
    const rel = (ms: number) => `开售${ms < 0 ? '前' : '后'} ${Math.abs(ms).toFixed(1)}ms`;
    this.note(task, `第一发定在${rel(sendAt - T)} 发出，预计${rel(margin)} 到达`);
    if (!(await this.clock.waitUntil(sendAt, () => this.alive(task)))) return true;

    let chain;
    try {
      chain = await fireChain(api, {
        stadiumId: config.stadiumId,
        date: task.date,
        mobile: task.mobile,
        candidates,
        releaseAt: T,
        now: () => this.clock.now(),
        maxShots: SNIPE_MAX_SHOTS,
        deadline: T + SNIPE_WINDOW_MS,
        isAlive: () => this.alive(task),
      });
    } catch (error) {
      // 登录失效：建单被会话校验拒绝，订单没建成
      task.creatingAt = undefined;
      throw error;
    }
    this.note(task, `狙击：${shotsText(chain.shots)}`);

    if (chain.kind === 'ordered') {
      const placed: PlacedOrder = {
        order: chain.order,
        payload: chain.payload,
        cancelAt: chain.order.orderCancelTime || chain.payload.timestamp + 15 * 60_000,
        cardPay: chain.candidate.card
          ? await payByCard(api, chain.order, chain.candidate.card, (t) => this.note(task, t))
          : undefined,
      };
      await this.onOrdered(task, selectionOf(chain.candidate), placed, config, api, 'snipe');
      return true;
    }
    if (chain.kind === 'unknown') {
      const message = `建单结果未知（${chain.reason}），请到小程序「我的 → 场馆订单」核对`;
      this.finish(task, 'failed', message);
      this.notify('建单结果未知', `${task.date}：${message}`);
      return true;
    }
    task.creatingAt = undefined;
    this.note(task, `狙击没中（${chain.reason}），转入轮询兜底`);
    return !this.alive(task);
  }

  /** 校时失败不致命：沿用上一次的偏差（首次就是 0，等同信任本机时钟） */
  private async calibrate(task: Task, n: number, label: string, merge = false): Promise<void> {
    try {
      const e = await this.clock.calibrate(n, merge);
      this.note(task, `${label}：服务器比本机${e.offset >= 0 ? '快' : '慢'} ${Math.abs(e.offset)}ms，最短往返 ${Math.round(e.rtt)}ms，${e.samples} 个样本`);
    } catch (error) {
      this.note(task, `${label}失败：${(error as Error).message}，沿用上次偏差`);
    }
  }

  /**
   * 抢场主循环。登录态和配置在进 grab 前一刻才读，等待期间重新导入的登录态能用上。
   * 捡漏遇 LoginExpiredError 不结束：清掉 creatingAt（建单被会话校验拒绝，订单未建成），
   * 保持 running 并暂停等重新导入，恢复后重进 grab（deadline 仍是 until）。
   * 定时抢场遇 LoginExpiredError 照旧抛出、任务失败。
   */
  private async grabWithPause(
    task: Task,
    watch: boolean,
  ): Promise<{ result: GrabResult; config: AppConfig; api: Api } | null> {
    const window = windowsText(task.plan);
    let pacingNoted = false;
    for (;;) {
      const { api, config } = this.getApi();
      if (watch && !pacingNoted && this.watchSlowIntervalMs) {
        pacingNoted = true;
        const hotFrom = watchHotFrom(task.date, task.plan, config.release.tzOffset);
        if (Date.now() < hotFrom) {
          this.note(
            task,
            `${formatMs(hotFrom, config.release.tzOffset).slice(5, 16)} 前每 ${this.watchSlowIntervalMs / 1000} 秒轮询一次，之后每 ${task.intervalMs / 1000} 秒`,
          );
        }
      }
      try {
        const result = await grab(api, config, {
          date: task.date,
          plan: task.plan,
          // 捡漏的 deadline 固定用 until，不随重启/恢复后移
          deadline: watch ? (task.until ?? 0) : Math.max(task.releaseAt, Date.now()) + task.timeoutMs,
          intervalMs: task.intervalMs,
          maxPrice: task.maxPrice,
          confirm: task.confirm,
          fast: !watch && Boolean(task.fast),
          burstUntil: !watch && task.fast ? task.releaseAt + BURST_WINDOW_MS : undefined,
          stopIfOwnOrder: watch || undefined,
          pruneStarted: watch || undefined,
          pruneBeforeStartMs: watch ? task.cutoffBeforeStartMs : undefined,
          pruneFromLastHour: watch ? task.cutoffFromLastHour : undefined,
          jitter: watch || undefined,
          slowUntil: watch ? watchHotFrom(task.date, task.plan, config.release.tzOffset) : undefined,
          slowIntervalMs: watch ? this.watchSlowIntervalMs : undefined,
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
          onPolled: watch
            ? (attempts, ms) => {
                task.attempts = attempts;
                const polls = this.polls.get(task.id) ?? [];
                polls.push({ at: Date.now(), text: `第 ${attempts} 次查询 · ${ms}ms` });
                if (polls.length > MAX_POLLS) polls.splice(0, polls.length - MAX_POLLS);
                this.polls.set(task.id, polls);
                if (attempts % 10 === 0) this.save();
              }
            : undefined,
        });
        return { result, config, api };
      } catch (error) {
        if (!(watch && error instanceof LoginExpiredError && this.alive(task))) throw error;
        if (task.creatingAt) {
          task.creatingAt = undefined;
          this.save();
        }
        task.loginPaused = true;
        this.note(task, '登录态失效，等待重新导入（npm run token）');
        this.notify('捡漏暂停', `${task.date} ${window}：登录态失效，重新导入后自动继续（npm run token）`);
        const recovered = await this.waitLogin(task);
        if (!this.alive(task) || !recovered) return null;
        task.loginPaused = false;
        this.note(task, '登录态恢复，继续捡漏');
      }
    }
  }

  /**
   * 捡漏暂停期间每 30 秒重新读凭证并验证登录态；恢复返回 true。
   * 被取消返回 false；超过 until 以失败结束并返回 false。期间随时可取消。
   */
  private async waitLogin(task: Task): Promise<boolean> {
    const until = task.until ?? 0;
    for (;;) {
      if (Date.now() >= until) {
        this.finish(task, 'failed', '截止前登录态未恢复');
        return false;
      }
      if (!(await this.sleepUntil(task, Math.min(Date.now() + this.loginRetryMs, until)))) return false;
      if (Date.now() >= until) {
        this.finish(task, 'failed', '截止前登录态未恢复');
        return false;
      }
      try {
        const { api, config } = this.getApi();
        await api.stadiumDetail(config.stadiumId);
        return true;
      } catch {
        this.note(task, `登录态仍未恢复，${Math.round(this.loginRetryMs / 1000)} 秒后再试`);
      }
    }
  }

  /** 等到开抢（含开售前预检与开抢前 5 秒连接预热）；中途被取消返回 false */
  private async prepare(task: Task): Promise<boolean> {
    const startAt = task.releaseAt - POLL_LEAD_MS;
    if (startAt <= Date.now()) return this.alive(task);

    this.note(task, `等待开售 ${task.releaseText}（${Math.round((task.releaseAt - Date.now()) / 1000)}s）`);

    if (task.releaseAt - Date.now() > PREFLIGHT_MIN_LEAD_MS) {
      if (!(await this.sleepUntil(task, task.releaseAt - PREFLIGHT_LEAD_MS))) return false;
      if (!(await this.preflightLoop(task))) return false;
    }

    if (task.releaseAt - Date.now() > WARMUP_MIN_LEAD_MS) {
      if (!(await this.sleepUntil(task, task.releaseAt - WARMUP_LEAD_MS))) return false;
      await this.warmup(task);
    }

    return this.sleepUntil(task, startAt);
  }

  /** 预检登录态，失败每 30 秒重试到离开售不足 40 秒；中途被取消返回 false */
  private async preflightLoop(task: Task): Promise<boolean> {
    let notified = false;
    while (!(await this.preflight(task, !notified))) {
      notified = true;
      if (task.releaseAt - Date.now() < PREFLIGHT_RETRY_MS + 10_000) break;
      if (!(await this.sleepUntil(task, Date.now() + PREFLIGHT_RETRY_MS))) return false;
    }
    return this.alive(task);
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
        this.notify('抢场预检失败', `${task.date} ${windowsText(task.plan)}：${message}`);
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

/** 多个窗口按优先级用 › 连起来 */
function windowsText(plan: Plan): string {
  return plan.windows.map((w) => w.join('-')).join(' › ');
}
