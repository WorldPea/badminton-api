import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { orderTail, redact } from './core/diagnostics.ts';
import { TaskSchedule, type ScheduledTask } from './core/schedule/index.ts';
import { Replay, type Phase } from './replay.ts';
import type { RequestObservation } from './requestObservation.ts';
import type { Api, MatrixCourt, OrderInfo } from './api.ts';
import type { EpisodeEvent, EpisodeReason, EpisodeTag } from './episodeEvent.ts';
import { appendOrderLog, DATA_DIR, type AppConfig } from './config.ts';
import { mtopPool, serverClock, type ServerClock } from './clock.ts';
import {
  BURST_WINDOW_MS,
  currentAccount,
  fetchMatrix,
  grab,
  limitsForSelection,
  orderNotice,
  OrderRefusedError,
  OrderUnknownError,
  SlotTakenError,
  payByCard,
  paymentNote,
  placeOrder,
  POLL_LEAD_MS,
  validPrice,
  WATCH_SLOW_INTERVAL_MS,
  watchHotFrom,
  type GrabOptions,
  type GrabMiss,
  type GrabResult,
  type PlacedOrder,
} from './domain.ts';
import { LoginExpiredError, MtopError } from './mtop.ts';
import { completeInventory, PREFETCH_WINDOW_MS, prefetchBudget, startPrefetch, usableInventory, type PrefetchRead, type Snapshot } from './prefetch.ts';
import { isFlexPlan, tileCourt, toMinutes, type Plan, type Selection } from './select.ts';
import { fireChain, prearm, selectionOf, shotsText, snipeTargets, type SnipeCandidate } from './snipe.ts';
import { formatMs, money, notify, sleep, todayInTz, waitUntil } from './util.ts';

/**
 * 定时抢场与捡漏：在服务端自己跑，不依赖浏览器是否开着。
 * 任务落盘到 data/tasks.json，服务重启后定时抢场按 releaseAt、捡漏按 until 重新挂上。
 */

export type { TaskStatus } from './core/schedule/index.ts';

type BookingLimits = {
  accountKey?: string;
  cardPay?: boolean;
  /** 本次允许的储值卡最高扣款（分），只有同时授权建单和扣卡才生效。 */
  maxCardPayment?: number;
  allowFullPrice?: boolean;
};

export type Task = ScheduledTask & BookingLimits & {
  episode?: EpisodeTag;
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
  /** 本任务首发的目标到网关时刻（相对开售毫秒，负数为提前）；缺省用 config.snipeMarginMs */
  snipeMarginMs?: number;
  /** 任务落盘的整单原价上限（分），网页和助手草稿传入的金额为元。 */
  maxPrice: number;
  timeoutMs: number;
  deadlineAt?: number;
  intervalMs: number;
  attempts: number;
  /** 捡漏：登录态失效暂停中，等待重新导入（npm run token） */
  loginPaused?: boolean;
  /**
   * 发请求前持久化的在途标记（Unix 毫秒），不能用于推算网络发送时间。
   * 重启时仍在执行且有标记、无订单号，须停下核对原单，避免重复建单。
   */
  creatingAt?: number;
  orderId?: string;
  bookedWindow?: [string, string];
  bookedCourt?: string;
  paymentUnknown?: boolean;
  immediate?: boolean;
  hidden?: boolean;
  orderClosed?: boolean;
  price?: number;
};

const TASKS_PATH = path.join(DATA_DIR, 'tasks.json');
/** 捡漏每次查询的流水只留最近这么多条，放内存不落盘（每 10 秒一条，写进 logs 会挤掉事件日志） */
const MAX_POLLS = 30;
/** 开售前多久预检登录态；离开售太近就不预检了，直接靠轮询 */
const PREFLIGHT_LEAD_MS = 5 * 60_000;
const PREFLIGHT_RETRY_MS = 30_000;
const PREFLIGHT_MIN_LEAD_MS = 60_000;
/** 开售前几秒热连接并刷鲜 MTOP 令牌 c，避免首次轮询吃冷握手延迟 */
const WARMUP_LEAD_MS = 5_000;
const WARMUP_MIN_LEAD_MS = 10_000;
/** 捡漏暂停后多久验证一次登录态是否恢复 */
const LOGIN_RETRY_MS = 30_000;
/** 准点狙击：离开售不足这么久就来不及备单校时，直接走轮询 */
const SNIPE_MIN_LEAD_MS = 2 * 60_000;
/** 开售前 90 秒备单（读矩阵、算折扣），60 秒精校时并开始保活连接，15 秒复核（与精校样本合并） */
const PREARM_LEAD_MS = 90_000;
const CALIBRATE_LEAD_MS = 60_000;
const FINAL_LEAD_MS = 15_000;
const RECHECK_LEAD_MS = 10_000;
const RECHECK_CUTOFF_MS = 5_000;
/** 一次狙击最多发几张建单、补枪到开售后几秒为止 */
const SNIPE_MAX_SHOTS = 10;
const SNIPE_WINDOW_MS = 5_000;

type PrearmData = Pick<GrabOptions, 'initialRecords' | 'preparedCards' | 'firstInventory'> & {
  budget: ReturnType<typeof prefetchBudget>;
};

function deadline(task: Task): number {
  return task.mode === 'watch' ? (task.until ?? 0) : task.deadlineAt ?? task.releaseAt + task.timeoutMs;
}

/** 脱机核对和自动恢复必须对同一份旧任务做出相同判断。 */
export function recoveryAction(task: Task) {
  if (task.orderId) return 'order';
  if (task.creatingAt || task.paymentUnknown || /结果未知|没拿到结果/.test(task.message ?? '')) return 'unknown';
  if (task.immediate || task.orderClosed) return 'interrupted';
  if (task.confirm && !task.accountKey) return 'unbound';
  const end = deadline(task);
  if (!Number.isFinite(task.releaseAt) || !Number.isFinite(end) || end <= Date.now()) return 'expired';
  return 'resume';
}

export type TaskInput = BookingLimits & {
  episode?: EpisodeTag;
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
  snipeMarginMs?: number;
  maxPrice: number;
  timeoutMs?: number;
  intervalMs?: number;
  warnings?: string[];
};

export type SchedulerDeps = {
  /** CLI 和离线核对只加载记录，不能唤醒其他定时任务。 */
  restore?: boolean;
  replayDir?: string;
  sampleDelays?: [number, number];
  /** 每次调用都重新读登录态和配置，允许等待期间重新导入同一账号的登录态。 */
  getApi: (observe?: (event: RequestObservation) => void, sample?: boolean, onOrderSent?: (read: PrefetchRead) => void) =>
    { api: Api; config: AppConfig; accountKey?: () => Promise<string>; readInventory?: PrefetchRead; loginChanged?: () => boolean;
      episodeProfile?: string };
  recordEpisode?: (event: EpisodeEvent) => void;
  recordOrder?: typeof appendOrderLog;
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

/** 交易结果未知优先于接口错误分类。只认结构化类型和单个明确返回码。 */
export function episodeFailure(error: unknown): EpisodeReason {
  if (error instanceof OrderUnknownError) return 'unknown';
  if (error instanceof LoginExpiredError) return 'login';
  if (error instanceof OrderRefusedError) return 'refused';
  if (error instanceof SlotTakenError) return error.rejection ?? 'refused';
  if (error instanceof MtopError && Array.isArray(error.ret) && error.ret.length === 1 && typeof error.ret[0] === 'string') {
    const code = error.ret[0].split('::', 1)[0];
    if (['FAIL_SYS_LIMIT_FLOW', 'FAIL_SYS_TRAFFIC_LIMIT', 'FAIL_BIZ_ACTION_TOO_FREQUENT', 'FAIL_BIZ_ORDER_CREATE_RATE_LIMIT'].includes(code)) return 'limited';
    if (['FAIL_SYS_USER_VALIDATE', 'FAIL_SYS_USER_RISK', 'FAIL_BIZ_USER_RISK'].includes(code)) return 'risk';
    if (['FAIL_SYS_TIMEOUT', 'FAIL_SYS_SERVICE_TIMEOUT', 'FAIL_SYS_HSF_TIMEOUT'].includes(code)) return 'network';
  }
  if (error instanceof Error && (error.name === 'TimeoutError' ||
      ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN'].includes((error as NodeJS.ErrnoException).code ?? ''))) return 'network';
  return 'error';
}

/** 只有完整的本轮候选观测才能区分未开售和没有合格组合。 */
export function emptyInventory(records: MatrixCourt[], plan: Plan): EpisodeReason {
  try {
    const byCourt = new Map(records.map(c => [c.name, c]));
    if (byCourt.size !== records.length) return 'error';
    const states = new Set<string>();
    const targets = plan.choices ?? plan.windows.map(window => ({ window, courts: plan.courts }));
    for (const { courts, window } of targets) for (const name of courts) {
      const court = byCourt.get(name);
      if (!court) return 'error';
      const rows = court.rowList.filter(row => row.startTime < window[1] && row.endTime > window[0]);
      const cells = tileCourt(court, window, row => row.inventory === 0 || row.inventory === 1);
      if (!cells || cells.length !== rows.length) return 'error';
      for (const row of rows) states.add(row.inSell);
    }
    if (states.size === 1 && states.has('NO_AVALIABLE_FOR_SALE')) return 'not-on-sale';
    if (states.size === 1 && states.has('AVALIABLE_FOR_SALE')) return 'not-enough';
  } catch { /* 无法解释的场馆回包不得推断售罄。 */ }
  return 'error';
}

export class Scheduler extends TaskSchedule<Task> {
  private recordEpisode?: SchedulerDeps['recordEpisode'];
  private misses = new WeakMap<Task, EpisodeReason>();
  private replays = new WeakMap<Task, Replay>();
  private replayErrors = new WeakMap<Task, { at: number; text: string }>();
  private replayDir?: string;
  private sampleDelays: [number, number];
  private polls = new Map<string, { at: number; text: string }[]>();
  private getApi: SchedulerDeps['getApi'];
  private recordOrder: typeof appendOrderLog;
  private notify: (title: string, text: string) => void;
  private loginRetryMs: number;
  private watchSlowIntervalMs: number;
  private clock: NonNullable<SchedulerDeps['clock']>;
  private keepWarm: NonNullable<SchedulerDeps['keepWarm']>;

  constructor(deps: SchedulerDeps) {
    super({ tasksPath: deps.tasksPath ?? TASKS_PATH, onEvent: deps.onEvent, sleep, waitUntil });
    this.getApi = deps.getApi;
    this.replayDir = deps.replayDir;
    this.sampleDelays = deps.sampleDelays ?? [1000, 9000];
    this.recordOrder = deps.recordOrder ?? appendOrderLog;
    this.recordEpisode = deps.recordEpisode;
    this.notify = deps.notify ? (title, text) => deps.notify!(redact(title), redact(text)) : notify;
    this.loginRetryMs = deps.loginRetryMs ?? LOGIN_RETRY_MS;
    this.watchSlowIntervalMs = deps.watchSlowIntervalMs ?? WATCH_SLOW_INTERVAL_MS;
    this.clock = deps.clock ?? serverClock;
    this.keepWarm = deps.keepWarm ?? ((until) => mtopPool.keepWarm(1000, until));
    this.restore(deps.restore);
  }

  private observeMiss(task: Task) {
    if (!task.episode || !this.recordEpisode) return;
    return (miss: GrabMiss) => {
      if ('error' in miss) this.misses.set(task, episodeFailure(miss.error));
      else if (!['taken','locked'].includes(this.misses.get(task) ?? ''))
        this.misses.set(task, emptyInventory(miss.records, miss.plan));
    };
  }

  private episode(task: Task, reason: EpisodeReason, placed?: PlacedOrder) {
    if (!this.recordEpisode || !task.episode || (task.confirm && !task.accountKey)) return;
    try {
      const { profile, generation, stadiumId, propertyValueId } = task.episode;
      const { windows, courts, courtsNeeded, choices, zoneFirst } = task.plan;
      const event: EpisodeEvent = {
        tag: { profile, generation, stadiumId, propertyValueId },
        at: task.finishedAt ?? Date.now(), date: task.date, mode: task.immediate ? 'immediate' : task.mode ?? 'release',
        plan: { windows, courts, courtsNeeded, ...(zoneFirst ? { zoneFirst } : {}),
          ...(choices ? { choices: choices.map(({ courts, window }) => ({ courts, window })) } : {}) },
        reason,
      };
      if (task.orderId) {
        event.reason = 'ordered';
        event.orderRef = task.orderId;
        if (task.bookedCourt && task.bookedWindow)
          event.actual = { courts: task.bookedCourt.split('/'), window: task.bookedWindow };
        event.payment = task.paymentUnknown ? 'unknown' : placed?.cardPay?.paid || placed?.order.status === 'PAID' ? 'paid'
          : placed?.order.status === 'UNPAID' ? 'unpaid' : 'unknown';
      } else if (task.creatingAt) event.reason = 'unknown';
      else if (reason === 'not-enough' || reason === 'not-on-sale') event.reason = this.misses.get(task) ?? 'error';
      Promise.resolve(this.recordEpisode(structuredClone(event))).catch(() => {});
    } catch { /* 情景记忆只观察，不影响原交易或触发重试。 */ }
  }

  override canRelease(): boolean {
    return super.canRelease() && !this.list().some(t =>
      (t.status === 'waiting' || t.status === 'running') && (t.creatingAt || t.orderId));
  }

  protected recover(task: Task): boolean {
    this.startReplay(task, true);
    const action = recoveryAction(task);
    if (action === 'order') {
      task.paymentUnknown = true;
      this.finish(task, 'success', '重启前已建单，支付结果待核对，请查看原订单', 'ordered');
      this.notify('已建单，支付待核对', task.date + ' 请查看原订单，勿重复付款');
    } else if (action === 'unknown') {
      this.finish(task, 'failed', '服务重启时建单结果未知，请到小程序「我的 → 场馆订单」核对', 'unknown');
      this.notify('建单结果未知', `${task.date} 的抢场任务在建单时服务被重启，请到小程序核对`);
    } else if (action === 'interrupted') {
      this.finish(task, 'failed', '即时请求中断，建单结果未知，请核对原订单，不再执行', 'unknown');
    } else if (action === 'unbound') {
      this.finish(task, 'failed', '旧任务未绑定账号，已停止，请核对后重挂', 'interrupted');
      this.notify('请重新确认订场账号', task.date + ' 旧版自动任务已停止');
    } else if (action === 'expired') {
      const window = task.mode === 'watch' ? '捡漏截止时刻' : '开抢窗口';
      this.finish(task, 'failed', `服务停机错过了${window}（${task.releaseText}）`, 'interrupted');
    } else {
      if (task.mode === 'watch') task.loginPaused = false;
      return true;
    }
    return false;
  }

  /** 给网页的任务列表：捡漏任务带上内存里的查询流水 polls（不写进 tasks.json） */
  view(): (Task & { polls?: { at: number; text: string }[] })[] {
    return this.list().filter(task =>
      !task.hidden && (!task.immediate || task.status === 'failed' || task.paymentUnknown)
    ).map((task) => {
      const polls = this.polls.get(task.id);
      const issue = this.replayErrors.get(task);
      if (!polls && !issue) return task;
      return { ...task, polls, logs: issue ? [...task.logs, issue] : task.logs };
    });
  }

  create(input: TaskInput): Task {
    if (input.confirm) this.assertAvailable(input);
    const task = this.newTask(input);
    this.note(
      task,
      `任务创建：${task.date} ${windowsText(task.plan)}，${
        task.mode === 'watch'
          ? `捡漏${task.confirm ? '（命中自动建单）' : '（只探路不下单）'}`
          : task.confirm ? '到点自动建单' : '只探路不下单'
      }${task.fast ? '（极速模式）' : ''}${task.snipeMarginMs === undefined ? '' : `，首发提前量 ${task.snipeMarginMs}ms`}`,
    );
    for (const warning of input.warnings ?? []) this.note(task, `⚠ ${warning}`);
    this.register(task);
    this.startReplay(task, false);
    this.launch(task);
    return task;
  }

  /** 预检前原位调整同一笔预约，保留计时器、任务 ID 和复盘。 */
  upgradeWaiting(id: string, input: TaskInput): Task {
    const task = this.tasks.get(id);
    if (!task || task.status !== 'waiting' || task.mode !== 'release' || task.creatingAt || task.orderId ||
        !this.canSnipe(task) || task.releaseAt - Date.now() <= PREFLIGHT_LEAD_MS ||
        !task.plan.zoneFirst || !input.confirm || !input.fast || input.mode === 'watch' ||
        !input.accountKey || input.accountKey !== task.accountKey || task.mobile !== input.mobile ||
        task.date !== input.date || task.releaseAt !== input.releaseAt) {
      throw new OrderRefusedError('任务已开始或预约信息不一致，未替换');
    }
    if (input.plan.choices) {
      if (!isFlexPlan(task.plan) || input.maxPrice !== task.maxPrice || input.maxCardPayment !== task.maxCardPayment ||
          input.cardPay !== task.cardPay || input.allowFullPrice !== task.allowFullPrice ||
          input.plan.courts.some(c => !task.plan.courts.includes(c)) ||
          input.plan.windows.some(([from, to]) => {
            for (let h = toMinutes(from); h < toMinutes(to); h += 60) {
              if (!task.plan.windows.some(([s, e]) => toMinutes(s) <= h && toMinutes(e) >= h + 60)) return true;
            }
            return false;
          })) throw new OrderRefusedError('指定组合必须在原任务的场地、时段和支付授权内');
    } else if (task.plan.courtsNeeded !== 1 || !isFlexPlan(input.plan) ||
               JSON.stringify(input.plan.windows) !== JSON.stringify(task.plan.windows) ||
               JSON.stringify(input.plan.courts) !== JSON.stringify(task.plan.courts)) {
      throw new OrderRefusedError('单场升级的选场范围不一致，未替换');
    }
    this.assertAvailable(input, task);
    const previous = { ...task };
    const text = input.plan.choices
      ? '已改为按指定组合顺序订场，最多一张订单'
      : '已更新为同一时段优先两块，无双场时订一块，限额按实际块数计算';
    Object.assign(task, {
      plan: input.plan, maxPrice: input.maxPrice, cardPay: input.cardPay === true,
      maxCardPayment: input.maxCardPayment, allowFullPrice: input.allowFullPrice === true,
      logs: this.appendLog([...task.logs], text),
    });
    try {
      this.save();
    } catch (error) {
      Object.assign(task, previous);
      throw error;
    }
    this.replays.get(task)?.updatePlan(task);
    return task;
  }

  private newTask(input: TaskInput): Task {
    const watch = input.mode === 'watch';
    const createdAt = Date.now();
    return {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      ...(input.episode && { episode: { ...input.episode } }),
      createdAt,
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
      accountKey: input.accountKey,
      cardPay: input.confirm && input.cardPay === true,
      maxCardPayment: input.maxCardPayment,
      allowFullPrice: input.cardPay ? input.allowFullPrice === true : true,
      // 极速模式对捡漏不可用
      fast: watch ? false : Boolean(input.fast),
      snipeMarginMs: watch ? undefined : input.snipeMarginMs,
      maxPrice: input.maxPrice,
      timeoutMs: input.timeoutMs ?? 120_000,
      deadlineAt: watch ? input.until : Math.max(input.releaseAt, createdAt) + (input.timeoutMs ?? 120_000),
      intervalMs: input.intervalMs ?? (watch ? 10_000 : 300),
      status: 'waiting',
      attempts: 0,
      logs: [],
    };
  }

  /** 即时请求只在发单前写入在途记录，不能作为定时任务恢复。 */
  private async immediate<R>(
    input: TaskInput,
    run: (task: Task, beforeCreate: () => void, discard: () => void) => Promise<R>,
  ): Promise<R> {
    if (!input.confirm) throw new OrderRefusedError('未确认建单');
    this.assertAvailable(input);
    const task = this.newTask(input);
    task.immediate = true;
    task.status = 'running';
    const beforeCreate = () => {
      this.assertAvailable(task);
      this.tasks.set(task.id, task);
      this.markCreating(task);
    };
    const discard = () => {
      if (this.tasks.get(task.id) !== task) return;
      this.tasks.delete(task.id);
      task.creatingAt = undefined;
      this.save();
    };
    try {
      return await run(task, beforeCreate, discard);
    } catch (error) {
      if (task.orderId) {
        if (task.status === 'running') this.episode(task, 'ordered');
        throw new Error('订单已生成，请核对原单，勿重复提交');
      }
      if (error instanceof OrderUnknownError) {
        this.finish(task, 'failed', '建单结果未知，请核对本人订单', 'unknown');
      } else {
        discard();
        this.episode(task, episodeFailure(error));
      }
      throw error;
    }
  }

  async bookNow(input: TaskInput, selection: Selection, api: Api, config: AppConfig, ignoreDiscounts: boolean) {
    return this.immediate(input, async (task, beforeCreate) => {
      this.checkEpisodeVenue(task, config);
      const placed = await placeOrder(api, { ...config, cardPay: task.cardPay }, {
        date: task.date,
        mobile: task.mobile,
        cells: selection.plans.flatMap(p => p.cells),
        ignoreDiscounts,
        maxPrice: task.maxPrice,
        maxCardPayment: task.maxCardPayment,
        allowFullPrice: task.allowFullPrice,
        beforeCreate,
        onCreated: (order) => this.recordCreated(task, order, selection),
      });
      await this.onOrdered(task, selection, placed, config, api, 'web');
      return placed;
    });
  }

  async bookCli(api: Api, config: AppConfig, options: GrabOptions & { accountKey: string; episode?: EpisodeTag }): Promise<GrabResult> {
    const { date, plan, mobile, confirm, accountKey, maxPrice, maxCardPayment, allowFullPrice, fast } = options;
    if (!accountKey) throw new OrderRefusedError('无法确认当前订场账号');
    if (!validPrice(maxPrice, config.maxPrice)) throw new OrderRefusedError('请核对原价上限');
    if (config.cardPay && !validPrice(maxCardPayment ?? 0, maxPrice)) {
      throw new OrderRefusedError('请核对扣卡上限');
    }
    return this.immediate({
      date, plan, mobile, confirm, accountKey, maxPrice, maxCardPayment, allowFullPrice, fast, episode: options.episode,
      cardPay: config.cardPay, releaseAt: Date.now(), releaseText: '命令行预约',
    }, async (task, beforeCreate, discard) => {
      this.checkEpisodeVenue(task, config);
      if (!options.singleAttempt) task.deadlineAt = options.deadline;
      let hit: Selection;
      const result = await grab(api, config, {
        ...options, stopIfOwnOrder: true, onMiss: this.observeMiss(task),
        onHit: (selection, attempt) => {
          hit = selection;
          options.onHit?.(selection, attempt);
        },
        beforeCreate: () => {
          options.beforeCreate?.();
          beforeCreate();
        },
        onSlotTaken: discard,
        onCreated: order => this.recordCreated(task, order, hit),
      });
      if (result.kind === 'ordered') {
        task.paymentUnknown = Boolean(result.placed.cardPay?.unknown || result.placed.persistenceError);
        this.finish(task, 'success', task.paymentUnknown ? '已建单，支付结果待核对' : '已建单', 'ordered', undefined, result.placed);
      } else this.episode(task, result.kind);
      return result;
    });
  }

  protected assertCancellable(task: Task): void {
    if (task.creatingAt) throw new Error('建单请求已经发出，没法取消；等结果出来再到小程序处理');
  }

  protected onCancelled(task: Task): void {
    this.replays.get(task)?.add('finish', { kind: 'end', outcome: '已取消' });
    this.episode(task, 'cancelled');
  }

  /** 建单或支付结果未知：在途标记没有对应的订单号，或付款没有结论且之后也没查到。 */
  private resultUnknown(task: Task): boolean {
    if (task.creatingAt && !task.orderId) return true;
    if (task.orderClosed) return false;
    return Boolean(task.paymentUnknown || /结果未知|没拿到结果/.test(task.message || ''));
  }

  /** 只清理已结束的任务。verified 表示用户确认已核对过订单，结果未知的任务移除后不再拦截同日建单。 */
  remove(id: string, verified = false): void {
    const task = this.tasks.get(id);
    if (!task) return;
    if (task.status === 'waiting' || task.status === 'running') throw new Error('任务还在等待或运行，请先取消再移除');
    if (this.cancelUnconfirmed(task)) throw new Error(task.message);
    if (!verified && this.resultUnknown(task)) throw new Error('建单或支付结果未知，请先到小程序核对订单，确认后再移除');
    if (task.orderId && !task.orderClosed && task.date >= todayInTz()) {
      task.hidden = true;
    } else {
      this.tasks.delete(id);
    }
    this.polls.delete(id);
    this.save();
  }

  observeOrder(order: Pick<OrderInfo, 'orderId' | 'status'> & Partial<Pick<OrderInfo, 'refundStatus' | 'payment'>>): void {
    const closed = order.status === 'CLOSED' || order.refundStatus === 'FULLY';
    if (!order.orderId || (!closed && order.status !== 'PAID')) return;
    const task = this.list().find(t => t.orderId === order.orderId && t.status === 'success');
    if (!task || task.orderClosed) return;
    if (!closed) {
      if (!this.resultUnknown(task)) return;
      // 只更新当前结论。原始超时日志、建单时的原价、结束时间和回放都保持不变。
      const previous = { paymentUnknown: task.paymentUnknown, message: task.message };
      const paid = order.payment;
      task.paymentUnknown = false;
      task.message = '查单确认已支付' + (paid != null && Number.isSafeInteger(paid) && paid >= 0 ? `，实付 ${money(paid)}` : '');
      try {
        this.save();
      } catch (error) {
        Object.assign(task, previous);
        throw error;
      }
      return;
    }
    if (task.hidden || task.immediate) this.tasks.delete(task.id);
    else task.orderClosed = true;
    this.save();
  }

  /** 等待开售前先排除同日冲突。仅用本人原单的明确终态解除已建单保护。 */
  async checkCliBooking(api: Api, date: string, accountKey: string, onReceipt?: (order: OrderInfo, at: number) => void) {
    for (const task of this.list()) {
      if (task.date !== date || task.accountKey !== accountKey || task.status !== 'success' ||
          !task.orderId || task.orderClosed || task.paymentUnknown) continue;
      const at = Date.now();
      const { order } = await api.orderById(task.orderId).catch(() => {
        throw new OrderRefusedError('无法确认同日订单状态，请先核对原单');
      });
      if (order?.orderId !== task.orderId) continue;
      if (order.status === 'CLOSED' || (order.status === 'PAID' && order.refundStatus === 'FULLY')) this.observeOrder(order);
      try { onReceipt?.(order, at); } catch { /* 记录更新不能改变同日防重 */ }
    }
    this.assertAvailable({ date, accountKey });
  }

  private assertAvailable(input: Pick<TaskInput, 'date' | 'accountKey'>, self?: Task): void {
    for (const other of this.tasks.values()) {
      if (other === self || other.date !== input.date || other.orderClosed) continue;
      if (input.accountKey && other.accountKey && input.accountKey !== other.accountKey) continue;
      if (other.orderId || this.resultUnknown(other) ||
          (other.confirm && (other.status === 'waiting' || other.status === 'running' || this.cancelUnconfirmed(other)))) {
        throw new OrderRefusedError('该日期已有自动任务、已建订单或待核对结果，请先核对原任务');
      }
    }
  }

  private startReplay(task: Task, restored: boolean) {
    if (!this.replayDir || task.immediate) return;
    // 写入失败只在当前任务视图提示，不再为诊断改写交易文件。
    const report = (text: string) => this.replayErrors.set(task, { at: Date.now(), text });
    try {
      this.replays.set(task, new Replay(this.replayDir, task, restored, report));
    } catch {
      const message = '复盘不可用，初始化失败，预约继续执行';
      report(message);
      console.error(message);
    }
  }

  private taskClient(task: Task, phase: Phase, onOrderSent?: (read: PrefetchRead) => void) {
    return this.checkTaskClient(task, this.getApi(this.replays.get(task)?.observer(phase), false, onOrderSent));
  }

  private checkEpisodeVenue(task: Task, config: AppConfig) {
    if (task.episode && (task.episode.stadiumId !== config.stadiumId || task.episode.propertyValueId !== config.propertyValueId))
      delete task.episode;
  }

  private async checkTaskClient(task: Task, { api, config, accountKey, readInventory, episodeProfile }: ReturnType<SchedulerDeps['getApi']>) {
    this.checkEpisodeVenue(task, config);
    if (task.episode && !task.accountKey && task.episode.profile !== episodeProfile) delete task.episode;
    if (task.accountKey && (await accountKey?.()) !== task.accountKey) {
      delete task.episode;
      throw new OrderRefusedError('登录账号与挂任务时不同，已停止，请核对账号');
    }
    if (task.cardPay && (config.cardPay !== true || !Number.isSafeInteger(task.maxCardPayment) || (task.maxCardPayment ?? 0) <= 0)) {
      throw new OrderRefusedError('储值卡已停用或缺少支付上限，已停止');
    }
    return { api, config: { ...config, cardPay: task.cardPay === true }, readInventory };
  }

  private markCreating(task: Task): void {
    if (!this.alive(task) || task.orderId || !(Date.now() < deadline(task))) {
      throw new OrderRefusedError('任务已结束或已建单');
    }
    this.assertAvailable(task, task);
    if (this.list().some(t => t !== task && t.status === 'running' && t.creatingAt)) {
      throw new OrderRefusedError('正在处理另一张订单，已停止本次建单');
    }
    if (task.creatingAt) return;
    task.creatingAt = Date.now();
    try {
      this.save();
    } catch {
      task.creatingAt = undefined;
      throw new OrderRefusedError('无法保存建单状态，未发送请求');
    }
  }

  private recordCreated(task: Task, order: OrderInfo, selection: Selection): void {
    task.orderId = order.orderId;
    task.price = order.price;
    task.bookedWindow = selection.window;
    task.bookedCourt = selection.plans.map(p => p.court).join('/');
    this.save();
  }

  protected afterRun(task: Task): void {
    if (this.cancelUnconfirmed(task)) return;
    const replay = this.replays.get(task);
    if (replay && task.confirm && task.mode !== 'watch' && task.startedAt &&
        (task.status === 'success' || task.status === 'failed') &&
        (task.creatingAt || task.attempts) && Date.now() >= task.releaseAt - POLL_LEAD_MS) {
      void this.sampleAfterRun(task, replay);
    }
  }

  protected onRunError(task: Task): void {
    return this.notify('任务状态保存异常', task.date + ' 请核对本人订单，勿重复下单');
  }

  /** 只在交易流程退出后补采，持续轮询已有观测则不额外查询。 */
  private async sampleAfterRun(task: Task, replay: Replay) {
    try {
      if (task.attempts > 1 && Date.now() > task.releaseAt + 12_000) return;
      for (const delay of this.sampleDelays) {
        await sleep(delay);
        if (!replay.ready || this.tasks.get(task.id) !== task || task.hidden || task.orderClosed ||
            this.list().some(t => t.status === 'running' || (t.status === 'waiting' && t.releaseAt - Date.now() <= PREARM_LEAD_MS))) return;
        const { api, config, accountKey } = this.getApi(replay.observer('sample'), true);
        if (task.accountKey && await accountKey?.() !== task.accountKey) return;
        await fetchMatrix(api, config, task.date);
      }
    } catch {
      replay.add('sample', { kind: 'stage', code: '补采异常，停止补采' });
    }
  }

  protected async run(task: Task): Promise<void> {
    try {
      // 极速定时抢场先打准点狙击；没打中（候选全被订走等）再落到下面的轮询兜底
      const prepared: PrearmData = { budget: prefetchBudget() };
      if (this.canSnipe(task) && (await this.runSnipe(task, prepared))) return;
      // 捡漏 releaseAt = 创建时刻，prepare() 会直接返回，跳过开售前预检与预热
      // prepare() 返回后再查一次，已取消的任务不能被 markRunning() 改回运行中。
      if (!(await this.prepare(task)) || !this.alive(task)) return;

      const watch = task.mode === 'watch';
      this.markRunning(task);
      if (!prepared.firstInventory) {
        this.replays.get(task)?.add(watch ? 'watch' : 'poll', { kind: 'stage', code: watch ? '开始捡漏' : '查询实时库存' });
      }
      this.note(task, watch ? '开始捡漏' : '开抢');

      const runResult = await this.grabWithPause(task, watch, prepared);
      if (!runResult || !this.alive(task)) return;
      const { result, config, api } = runResult;
      task.attempts = result.attempts;

      const outcome = {
        'already-booked': '发现本人已有订单，已停止',
        'all-started': '全部时段已截止',
        'not-on-sale': '截止前未观测到开售',
        'not-enough': '截止前无合格场地',
        'over-price': '超过原价上限',
        'dry-run': '试算命中，未下单',
        ordered: '已建单', cancelled: '已取消',
      }[result.kind];
      switch (result.kind) {
        case 'cancelled':
          return;
        case 'already-booked':
          if (task.confirm) {
            this.finish(task, 'failed', '发现与目标时段重叠的本人订单，请核对是否订满，不再建单', result.kind, outcome);
            this.notify('已有本人订单', task.date + ' 请核对原订单');
            return;
          }
          this.finish(task, 'success', '该时段已有你的订单，停止捡漏', result.kind, outcome);
          return;
        case 'all-started':
          this.finish(task, 'failed', '目标时段都已开始', result.kind, outcome);
          return;
        case 'not-on-sale':
          this.finish(
            task,
            'failed',
            watch ? '截止前没捡到（目标日期还没开售）' : `${task.date} 还没开售（检查释放天数与时刻）`,
            result.kind,
            outcome,
          );
          return;
        case 'not-enough':
          this.finish(
            task,
            'failed',
            watch
              ? `截止前没捡到（轮询 ${result.attempts} 次）`
              : task.plan.choices || isFlexPlan(task.plan)
                ? `轮询 ${result.attempts} 次，没抢到符合条件的场地`
                : `轮询 ${result.attempts} 次没凑够 ${task.plan.courtsNeeded} 块场`,
            result.kind,
            outcome,
          );
          return;
        case 'over-price':
          this.finish(task, 'failed', `合计 ${money(result.selection.totalPrice)} 超过上限 ${money(task.maxPrice)}，未下单`, result.kind, outcome);
          return;
        case 'dry-run':
          this.finish(task, 'success', `命中但未下单（只探路），合计 ${money(result.selection.totalPrice)}`, result.kind, outcome);
          return;
        case 'ordered':
          await this.onOrdered(task, result.selection, result.placed, config, api, watch ? 'watch' : 'scheduler');
          return;
      }
    } catch (error) {
      if (!this.alive(task)) return;
      if (task.orderId) {
        task.paymentUnknown = true;
        this.finish(task, 'success', '已建单，支付状态待核对', 'ordered');
        this.notify('已建单，支付待核对', task.date + ' 请查看原订单');
        return;
      }
      if (error instanceof OrderRefusedError || error instanceof LoginExpiredError) task.creatingAt = undefined;
      const message = (error as Error).message;
      this.finish(task, 'failed', message, episodeFailure(error), error instanceof OrderUnknownError ? '建单结果未知' :
        error instanceof LoginExpiredError ? '登录态失效' : error instanceof OrderRefusedError ? '建单被拒或保护条件未通过' : '执行异常');
      if (error instanceof OrderUnknownError) this.notify('建单结果未知', message);
      else if (task.confirm) this.notify('订场任务停止', task.date + ' ' + message);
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
    task.paymentUnknown = Boolean(placed.cardPay?.unknown || placed.persistenceError);
    this.finish(task, 'success', `建单 ${orderTail(placed.order.orderId)}，${money(placed.order.price)}`, 'ordered', '已建单', placed);
    const deadline = formatMs(placed.cancelAt, config.release.tzOffset);
    this.note(task, paymentNote(placed, deadline));
    const notice = orderNotice(task.date, selection, placed, deadline);
    if (!task.immediate || task.paymentUnknown) this.notify(notice.title, notice.text);
    try {
      this.recordOrder({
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
    } catch {
      this.note(task, '订单记录追加失败，已保留订单号，请核对原订单');
    }
  }

  /** 准点备单支持单场以及显式授权的同窗双场优先，其他多场任务仍走轮询。 */
  private isFastRelease(task: Task): boolean {
    return (
      task.mode !== 'watch' &&
      Boolean(task.fast) &&
      task.confirm &&
      (task.plan.courtsNeeded === 1 || isFlexPlan(task.plan) || !!task.plan.choices?.length)
    );
  }

  private canSnipe(task: Task): boolean {
    return this.isFastRelease(task) && task.releaseAt - Date.now() >= SNIPE_MIN_LEAD_MS;
  }

  /**
   * 准点狙击（见 snipe.ts）：T-5 分钟预检登录态 → T-90 秒备单 → T-60 秒精校时并保活连接 → T-15 秒复核（合并样本）
   * → 第一发按服务器时间在开售后约一个往返到达 → 按返回逐发补枪。
   * 返回 true = 任务已有结论（成功 / 结果未知 / 取消）；false = 没打中，交给轮询兜底。
   */
  private async runSnipe(task: Task, prepared: PrearmData): Promise<boolean> {
    const T = task.releaseAt;
    this.note(task, `等待开售 ${task.releaseText}（准点狙击）`);
    if (!(await this.sleepUntil(task, T - PREFLIGHT_LEAD_MS))) return true;
    if (!(await this.preflightLoop(task))) return true;

    if (!(await this.sleepUntil(task, T - PREARM_LEAD_MS))) return true;
    let candidates: SnipeCandidate[];
    try {
      const { api, config } = await this.taskClient(task, 'prearm');
      candidates = await prearm(api, config, task.date, task.plan, (t) => this.note(task, t), {
        maxPrice: Math.min(task.maxPrice, config.maxPrice),
        quoteUntil: T - CALIBRATE_LEAD_MS,
        onRecords: (rows) => {
          checkExistingOrder(rows, task.plan);
          prepared.initialRecords = rows;
        },
      });
      if (task.cardPay && task.accountKey && candidates.some(c => c.card)) {
        prepared.preparedCards = {
          stadiumId: config.stadiumId, propertyValueId: config.propertyValueId, date: task.date, candidates,
          onReuse: () => this.replays.get(task)?.add('poll', { kind: 'stage', code: '复用备单卡价' }),
        };
      }
    } catch (error) {
      if (error instanceof OrderRefusedError) throw error;
      this.replays.get(task)?.add('prearm', { kind: 'stage', code: '备单失败，切换轮询' });
      this.note(task, `开售前备单失败：${(error as Error).message}，改用轮询`);
      return false;
    }
    const replay = this.replays.get(task);
    if (replay) replay.add('prearm', { kind: 'candidates', options: candidates.map(c => ({
      court: c.court, window: c.window, original: c.cells.reduce((n, x) => n + x.price, 0), quote: c.card?.discountedPrice,
    })) });
    if (!candidates.length) {
      this.note(task, '备单无合格候选，改用轮询');
      return false;
    }
    const flex = isFlexPlan(task.plan);
    const choices = task.plan.choices;
    if (flex && candidates.every(c => selectionOf(c).plans.length === 1)) {
      replay?.add('prearm', { kind: 'stage', code: '备单仅有单场，等开售后复查双场' });
      this.note(task, '备单时只有单场，开售后重新检查所有时段是否有双场');
      return false;
    }
    this.note(
      task,
      `备单：${candidates.map((c) => `${c.court}${choices ? '@' + c.window.join('-') : ''}（${c.card ? `卡后 ${money(c.card.discountedPrice)}` : `原价 ${money(c.cells.reduce((n, x) => n + x.price, 0))}`}）`).join(' › ')}`,
    );

    if (!(await this.sleepUntil(task, T - CALIBRATE_LEAD_MS))) return true;
    await this.calibrate(task, 12, '校时');
    // 校时后立刻保活：12-11 复核前连接闲置了 45 秒
    this.keepWarm(T + SNIPE_WINDOW_MS);
    if (!(await this.sleepUntil(task, T - FINAL_LEAD_MS))) return true;
    await this.calibrate(task, 4, '复核校时', true);
    if (!this.alive(task)) return true;
    let chainDone = false;
    let stopPrefetch: ReturnType<typeof startPrefetch> | undefined;
    const { api, config, readInventory } = await this.taskClient(task, 'snipe', task.accountKey ? read => {
      if (chainDone || stopPrefetch || !this.alive(task)) return;
      stopPrefetch = this.prefetchWhileCreating(task, config, read, prepared.budget);
    } : undefined);
    if (!this.alive(task)) return true;
    const margin = task.snipeMarginMs ?? config.snipeMarginMs ?? Math.max(5, Math.ceil(this.clock.rtt));
    const sendAt = T + margin - this.clock.rtt / 2;
    this.markRunning(task);
    const rel = (ms: number) => `开售${ms < 0 ? '前' : '后'} ${Math.abs(ms).toFixed(1)}ms`;
    replay?.add('snipe', { kind: 'aim', sendAt, marginMs: margin });
    this.note(task, `第一发定在${rel(sendAt - T)} 发出，预计${rel(margin)} 到达`);
    const recheck = this.scheduleRecheck(task, config, readInventory, candidates, sendAt);
    if (!(await this.clock.waitUntil(sendAt, () => this.alive(task)))) return true;
    if (recheck?.conflict) throw recheck.conflict;
    if (recheck?.candidates) candidates = recheck.candidates;

    let chain;
    let snapshot: Snapshot | undefined;
    try {
      chain = await fireChain(api, {
        stadiumId: config.stadiumId,
        date: task.date,
        mobile: task.mobile,
        candidates,
        maxPrice: Math.min(task.maxPrice, config.maxPrice),
        maxCardPayment: task.maxCardPayment,
        allowFullPrice: task.allowFullPrice ?? !task.cardPay,
        allowSingleFallback: flex,
        choices,
        refreshAfter: flex || choices || candidates.length === 1 ? 1 : 2,
        onCardRejected: () => { prepared.preparedCards = undefined; },
        beforeCreate: (candidate) => {
          this.markCreating(task);
          replay?.add('snipe', { kind: 'choice', court: candidate.court, window: candidate.window,
            original: candidate.cells.reduce((n, x) => n + x.price, 0) });
        },
        releaseAt: T,
        now: () => this.clock.now(),
        maxShots: SNIPE_MAX_SHOTS,
        deadline: T + SNIPE_WINDOW_MS,
        isAlive: () => this.alive(task),
      });
    } catch (error) {
      if (task.creatingAt && !(error instanceof LoginExpiredError || error instanceof OrderRefusedError)) {
        throw new OrderUnknownError('建单结果未知，请核对本人订单');
      }
      throw error;
    } finally {
      chainDone = true;
      try { snapshot = stopPrefetch?.(); } catch { /* 预取收尾失败不能覆盖交易结果 */ }
    }

    if (chain.kind === 'ordered') {
      const selection = selectionOf(chain.candidate);
      const cardLimit = flex || choices
        ? limitsForSelection(task.maxPrice, task.maxCardPayment, selection.hours / 2).maxCardPayment
        : task.maxCardPayment;
      this.recordCreated(task, chain.order, selection);
      this.note(task, `狙击：${shotsText(chain.shots)}`);
      const placed: PlacedOrder = {
        order: chain.order,
        payload: chain.payload,
        cancelAt: chain.order.orderCancelTime || chain.payload.timestamp + 15 * 60_000,
        cardPay: task.cardPay && chain.candidate.card
          ? await payByCard(api, chain.order, chain.candidate.card, (t) => this.note(task, t), cardLimit)
          : undefined,
      };
      await this.onOrdered(task, selection, placed, config, api, 'snipe');
      return true;
    }
    this.note(task, `狙击：${shotsText(chain.shots)}`);
    if (chain.kind === 'unknown') {
      const message = `建单结果未知（${chain.reason}），请到小程序「我的 → 场馆订单」核对`;
      this.finish(task, 'failed', message, 'unknown', '建单结果未知');
      this.notify('建单结果未知', `${task.date}：${message}`);
      return true;
    }
    task.creatingAt = undefined;
    const rejected = chain.rejected;
    if (task.episode && rejected) this.misses.set(task, rejected.kind);
    if (task.accountKey && rejected) {
      prepared.firstInventory = current => this.inventoryAfterRejection(task, current, rejected,
        config.stadiumId === current.stadiumId && config.propertyValueId === current.propertyValueId ? snapshot : undefined);
      const reason = (chain.shots.length === 1 ? '首发' : `第 ${chain.shots.length} 发`) +
        (rejected.kind === 'locked' ? '锁定失败' : '无货');
      replay?.add('snipe', { kind: 'stage', code: reason });
      this.note(task, `狙击没中（${reason}），按库存重新选场`);
    } else {
      replay?.add('snipe', { kind: 'stage', code: chain.reason.startsWith('锁失败') ? '锁失败后重查' :
        chain.reason.startsWith('连续') ? (flex || choices ? '组合无货后重查' : '连续无货后重查') : '准点阶段结束后重查' });
      this.note(task, `狙击没中（${chain.reason}），转入轮询兜底`);
    }
    return !this.alive(task);
  }

  /** 复核与准点等待并行。只剔除失效备单，不临时询价，也不把旧报价套给新场次。 */
  private scheduleRecheck(
    task: Task, config: AppConfig, read: PrefetchRead | undefined, prepared: SnipeCandidate[], sendAt: number,
  ) {
    const { plan, releaseAt } = task;
    if (!read || !task.accountKey || plan.courtsNeeded !== 1 || plan.zoneFirst || plan.choices || plan.windows.length !== 1) return;
    const cutoff = releaseAt - RECHECK_CUTOFF_MS;
    if (sendAt <= cutoff || this.clock.now() >= cutoff) return;
    const result: { candidates?: SnipeCandidate[]; conflict?: OrderRefusedError } = {};
    const replay = this.replays.get(task);
    const stage = (code: string) => replay?.add('recheck', { kind: 'stage', code });
    setTimeout(async () => {
      const remaining = cutoff - this.clock.now();
      if (remaining <= 0 || !this.alive(task)) return;
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
        if (this.alive(task)) stage('库存复核超时，保留原备单');
      }, Math.ceil(remaining));
      try {
        const { stadiumId, propertyValueId } = config;
        const { records } = await read({ stadiumId, propertyValueId, date: task.date }, controller.signal, replay?.observer('recheck'));
        if (!this.alive(task) || controller.signal.aborted || this.clock.now() >= cutoff) return;
        checkExistingOrder(records, plan);
        if (!completeInventory(records, plan, 'preopen')) return stage('库存复核不完整，保留原备单');
        const fresh = snipeTargets(records, plan);
        const valid = prepared.filter(c => fresh.some(f => isDeepStrictEqual(f.cells, c.cells)));
        if (this.clock.now() >= cutoff) return;
        result.candidates = valid;
        stage(valid.length === prepared.length ? '库存复核无变化' : '库存复核剔除失效备单');
      } catch (error) {
        if (!this.alive(task) || controller.signal.aborted || this.clock.now() >= cutoff) return;
        if (error instanceof OrderRefusedError) result.conflict = error;
        else stage('库存复核失败，保留原备单');
      } finally {
        clearTimeout(timer);
      }
    }, Math.max(0, Math.ceil(releaseAt - RECHECK_LEAD_MS - this.clock.now())));
    return result;
  }

  private prefetchWhileCreating(task: Task, config: AppConfig, read: PrefetchRead, budget: PrearmData['budget']) {
    const params = { stadiumId: config.stadiumId, propertyValueId: config.propertyValueId, date: task.date };
    const observe = this.replays.get(task)?.observer('prefetch');
    return startPrefetch(task.releaseAt, () => this.clock.now(), () => this.alive(task) && !!task.creatingAt && !task.orderId,
      async signal => (await read(params, signal, observe)).records, budget);
  }

  private inventoryAfterRejection(
    task: Task, config: AppConfig, rejected: { court: string; window: string[]; sent: number }, snapshot?: Snapshot,
  ): MatrixCourt[] | undefined {
    const now = this.clock.now();
    const hit = snapshot && now < task.releaseAt + PREFETCH_WINDOW_MS &&
      usableInventory(snapshot, now, task.plan, rejected, Math.min(task.maxPrice, config.maxPrice));
    this.replays.get(task)?.add('poll', { kind: 'stage', code: hit ? '采用预取库存' : '预取未命中，实时重查' });
    return hit ? snapshot.records : undefined;
  }

  /** 校时失败不致命：沿用上一次的偏差（首次就是 0，等同信任本机时钟） */
  private async calibrate(task: Task, n: number, label: string, merge = false): Promise<void> {
    try {
      const replay = this.replays.get(task);
      const e = await this.clock.calibrate(n, merge, replay?.observer('calibration'));
      replay?.add('calibration', { kind: 'clock', ...e });
      this.note(task, `${label}：服务器比本机${e.offset >= 0 ? '快' : '慢'} ${Math.abs(e.offset)}ms，最短往返 ${Math.round(e.rtt)}ms，${e.samples} 个样本`);
    } catch (error) {
      this.replays.get(task)?.add('calibration', { kind: 'stage', code: '校时失败' });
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
    { budget, ...prepared }: PrearmData,
  ): Promise<{ result: GrabResult; config: AppConfig; api: Api } | null> {
    const window = windowsText(task.plan);
    let pacingNoted = false;
    for (;;) {
      let loginChanged: (() => boolean) | undefined;
      try {
        const canPrefetch = this.isFastRelease(task) && !!task.accountKey;
        let sent: number | undefined;
        let stopPrefetch: ReturnType<typeof startPrefetch> | undefined;
        const client = this.getApi(this.replays.get(task)?.observer(watch ? 'watch' : 'poll'), false, canPrefetch ? read => {
          if (sent === undefined || stopPrefetch || !this.alive(task)) return;
          stopPrefetch = this.prefetchWhileCreating(task, config, read, budget);
        } : undefined);
        // 账号核验本身也可能报失效，须在等待回包前记住这次请求的登录态。
        loginChanged = client.loginChanged;
        const { api, config } = await this.checkTaskClient(task, client);
        if (!this.alive(task)) return null;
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
        let hit: Selection;
        const result = await grab(api, config, {
          date: task.date,
          plan: task.plan,
          onMiss: this.observeMiss(task),
          // 捡漏的 deadline 固定用 until，不随重启/恢复后移
          deadline: deadline(task),
          ...prepared,
          intervalMs: task.intervalMs,
          maxPrice: Math.min(task.maxPrice, config.maxPrice),
          maxCardPayment: task.maxCardPayment,
          allowFullPrice: task.allowFullPrice ?? !task.cardPay,
          confirm: task.confirm,
          fast: !watch && Boolean(task.fast),
          burstUntil: !watch && task.fast ? task.releaseAt + BURST_WINDOW_MS : undefined,
          stopIfOwnOrder: watch || task.confirm,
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
            this.markCreating(task);
            if (canPrefetch) {
              const now = this.clock.now();
              if (now < task.releaseAt + PREFETCH_WINDOW_MS) sent = now;
            }
          },
          afterCreate: canPrefetch ? rejected => {
            const started = sent;
            const stop = stopPrefetch;
            sent = undefined;
            stopPrefetch = undefined;
            const snapshot = stop?.();
            if (started === undefined || !rejected || this.clock.now() >= task.releaseAt + PREFETCH_WINDOW_MS) return;
            return () => this.inventoryAfterRejection(task, config, {
              court: rejected.plans.map(p => p.court).join('/'), window: rejected.window, sent: started,
            }, snapshot);
          } : undefined,
          onCreated: (order) => this.recordCreated(task, order, hit),
          onSlotTaken: () => {
            if (task.creatingAt) {
              task.creatingAt = undefined;
              this.save();
            }
          },
          onHit: (selection, attempts) => {
            hit = selection;
            this.replays.get(task)?.add(watch ? 'watch' : 'poll', { kind: 'choice',
              court: selection.plans.map(p => p.court).join('/'), window: selection.window, original: selection.totalPrice });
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
        const recovered = await this.waitLogin(task, loginChanged);
        if (!this.alive(task) || !recovered) return null;
        task.loginPaused = false;
        this.note(task, '登录态恢复，继续捡漏');
      }
    }
  }

  /**
   * 捡漏暂停期间每 30 秒检查本地凭据，换入新登录态后再联网验证。
   * 被取消返回 false；超过 until 以失败结束并返回 false。期间随时可取消。
   */
  private async waitLogin(task: Task, loginChanged?: () => boolean): Promise<boolean> {
    const until = task.until ?? 0;
    for (;;) {
      if (Date.now() >= until) {
        this.finish(task, 'failed', '截止前登录态未恢复', 'login');
        return false;
      }
      if (!(await this.sleepUntil(task, Math.min(Date.now() + this.loginRetryMs, until)))) return false;
      if (Date.now() >= until) {
        this.finish(task, 'failed', '截止前登录态未恢复', 'login');
        return false;
      }
      let candidate: ReturnType<SchedulerDeps['getApi']> | undefined;
      try {
        if (loginChanged && !loginChanged()) continue;
        candidate = this.getApi(this.replays.get(task)?.observer('preflight'));
        await candidate.api.stadiumDetail(candidate.config.stadiumId);
        return true;
      } catch (error) {
        if (!this.alive(task)) return false;
        if (error instanceof LoginExpiredError) loginChanged = candidate?.loginChanged;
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

  /** 预检每 30 秒重试到离开售不足 40 秒。确认过期后只等本地会话更换。 */
  private async preflightLoop(task: Task): Promise<boolean> {
    let notified = false;
    let loginChanged: (() => boolean) | undefined;
    while (this.alive(task)) {
      let client: ReturnType<SchedulerDeps['getApi']> | undefined;
      try {
        if (!loginChanged || loginChanged()) {
          client = this.getApi(this.replays.get(task)?.observer('preflight'));
          const started = Date.now();
          await client.api.stadiumDetail(client.config.stadiumId);
          if (!this.alive(task)) return false;
          this.note(task, `预检通过：登录态有效（${Date.now() - started}ms）`);
          return true;
        }
      } catch (error) {
        if (!this.alive(task)) return false;
        if (error instanceof LoginExpiredError) loginChanged = client?.loginChanged;
        const message = (error as Error).message;
        this.note(task, `预检失败：${message}；${PREFLIGHT_RETRY_MS / 1000} 秒后再试`);
        if (!notified) {
          this.notify('抢场预检失败', `${task.date} ${windowsText(task.plan)}：${message}`);
          notified = true;
        }
      }
      if (task.releaseAt - Date.now() < PREFLIGHT_RETRY_MS + 10_000) break;
      if (!(await this.sleepUntil(task, Date.now() + PREFLIGHT_RETRY_MS))) return false;
    }
    return this.alive(task);
  }

  /** 开抢前几秒打一次轻请求，把 HTTPS keep-alive 连接热好并刷新 c 令牌；失败不终止任务 */
  private async warmup(task: Task): Promise<void> {
    try {
      const { api, config } = this.getApi(this.replays.get(task)?.observer('preflight'));
      const started = Date.now();
      await api.stadiumDetail(config.stadiumId);
      this.note(task, `连接预热完成（${Date.now() - started}ms）`);
    } catch (error) {
      this.note(task, `连接预热失败：${(error as Error).message}（继续准点开抢）`);
    }
  }

  private finish(task: Task, status: 'success' | 'failed', message: string, reason: EpisodeReason, outcome?: string, placed?: PlacedOrder): void {
    this.setResult(task, status, message);
    const paid = placed?.cardPay?.paid || placed?.order.status === 'PAID';
    this.replays.get(task)?.add('finish', {
      kind: 'end', outcome: outcome ?? (task.orderId ? '已建单' : task.creatingAt ? '建单结果未知' : '未完成'),
      court: task.bookedCourt, window: task.bookedWindow,
      payment: !task.orderId ? undefined : task.paymentUnknown ? '支付待核对' : paid ? '已支付' : '待付款',
      amount: task.paymentUnknown ? undefined : placed?.cardPay?.payment ?? task.price,
    });
    this.note(task, status === 'failed' ? `失败：${message}` : message);
    this.episode(task, reason, placed);
  }
}

export function checkExistingOrder(rows: MatrixCourt[], plan: Plan): void {
  for (const court of rows) {
    for (const row of court.rowList) {
      if (row.curUserOrder && plan.windows.some(([start, end]) =>
        toMinutes(row.startTime) < toMinutes(end) && toMinutes(row.endTime) > toMinutes(start))) {
        throw new OrderRefusedError('已有同一时段的本人订单，请核对后再订');
      }
    }
  }
}

/** 多个窗口按优先级用 › 连起来 */
function windowsText(plan: Plan): string {
  return plan.windows.map((w) => w.join('-')).join(' › ');
}
