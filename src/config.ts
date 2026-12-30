import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Credentials } from './mtop.ts';
import type { Plan } from './select.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DATA_DIR = path.join(root, 'data');
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
export const CREDENTIALS_PATH = path.join(DATA_DIR, 'credentials.json');
export const ORDER_LOG_PATH = path.join(DATA_DIR, 'orders.jsonl');

export type AppConfig = {
  stadiumId: number;
  propertyValueId: number;
  /** 下单用的预留手机号，必须填 */
  contactMobile: string;
  plan: Plan;
  release: {
    /** 提前几天开售：普通账户 2，VIP 会员 6 */
    daysBefore: number;
    /** 开售时刻，北京时间 */
    time: string;
    tzOffset: string;
  };
  pollIntervalMs: number;
  /** 单次下单金额上限（分），默认 ¥500 */
  maxPrice: number;
  /** token --proxy 开始时系统代理已是 Proxyman 的话，抓完改成这个代理（如 Clash 的 127.0.0.1:7890）；不填就保持原样 */
  restoreProxy?: string;
  /** 开启储值卡功能；实际付款还需本次建单的扣款授权与限额 */
  cardPay?: boolean;
  /** Server酱 SendKey：配了就把抢到/失败/登录态失效等通知同时推到微信 */
  serverChanKey?: string;
  /**
   * 准点狙击：第一发建单预计在开售后多少毫秒到达；不填 = 实测往返耗时（保证不早到）。
   * 可以填负数让第一发在开售前到达（开售前到达被拒会按「还没开售」重打，见 snipe.ts PRE_OPEN_GRACE_MS）
   */
  snipeMarginMs?: number;
};

export const DEFAULT_CONFIG: AppConfig = {
  stadiumId: 2158,
  propertyValueId: 43986612,
  contactMobile: '',
  plan: {
    windows: [
      ['10:00', '12:00'],
      ['12:00', '14:00'],
      ['14:00', '16:00'],
      ['16:00', '18:00'],
    ],
    courts: ['B7', 'B6', 'B5', 'A7', 'A6', 'A5'],
    courtsNeeded: 2,
  },
  release: { daysBefore: 2, time: '07:00:00', tzOffset: '+08:00' },
  pollIntervalMs: 300,
  maxPrice: 50000,
};

export function ensureDataDir(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
}

/** 默认计划允许多个窗口，具体提交模式的附加限制由订场入口检查。 */
export function selectionFields(windows: unknown, courts: unknown, courtsNeeded: unknown): Plan {
  if (!Array.isArray(windows) || !windows.length) throw new Error('缺少有效时段');
  for (const w of windows) {
    if (!Array.isArray(w) || w.length !== 2 ||
        !w.every(t => typeof t === 'string' && /^([01]\d|2[0-3]):00$/.test(t)) || w[0] >= w[1]) {
      throw new Error('时间窗口必须为正向整点时段');
    }
  }
  if (new Set(windows.map(w => w.join('-'))).size !== windows.length) throw new Error('时段重复');
  if (!Array.isArray(courts) || !courts.length || courts.some(c => typeof c !== 'string' || !c || c.trim() !== c) ||
      new Set(courts).size !== courts.length || typeof courtsNeeded !== 'number' ||
      !Number.isSafeInteger(courtsNeeded) || courtsNeeded < 1 || courtsNeeded > courts.length) {
    throw new Error('请核对场地列表和所需块数，场地不能重复');
  }
  return { windows: [...windows], courts: [...courts], courtsNeeded };
}

export function checkRelease(daysBefore: unknown, time: unknown): asserts daysBefore is number {
  if (typeof daysBefore !== 'number' || !Number.isSafeInteger(daysBefore) || daysBefore < 0 || daysBefore > 14 ||
      typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time)) throw new Error('开售时间无效');
}

/** 旧版默认配置也能保存 HH:mm。只在读取和保存配置时补零秒。 */
export function configTime(time: string): string {
  return typeof time === 'string' && /^\d{2}:\d{2}$/.test(time) ? time + ':00' : time;
}

export function checkSnipeMargin(ms: unknown): asserts ms is number | undefined {
  if (ms !== undefined && (typeof ms !== 'number' || !Number.isSafeInteger(ms) || Math.abs(ms) > 1000)) {
    throw new Error('首发提前量应为 -1000 到 1000 之间的整数毫秒');
  }
}

const object = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value);

function validatedConfig(config: AppConfig): AppConfig {
  if (!object(config) || !object(config.release) || !object(config.plan)) throw new Error('预约配置格式错误');
  if (![config.stadiumId, config.propertyValueId, config.pollIntervalMs, config.maxPrice].every(n => Number.isSafeInteger(n) && n > 0))
    throw new Error('场馆标识、轮询间隔和原价上限必须是正整数');
  if (typeof config.contactMobile !== 'string' || (config.contactMobile && !/^1[3-9]\d{9}$/.test(config.contactMobile)))
    throw new Error('手机号格式不对');
  if (config.cardPay !== undefined && typeof config.cardPay !== 'boolean') throw new Error('储值卡开关必须是布尔值');
  for (const key of ['restoreProxy', 'serverChanKey'] as const) {
    if (config[key] !== undefined && typeof config[key] !== 'string') throw new Error(`${key} 必须是字符串`);
  }
  const { windows, courts, courtsNeeded } = config.plan;
  selectionFields(windows, courts, courtsNeeded);
  const { daysBefore, time, tzOffset } = config.release;
  const normalized = configTime(time);
  checkRelease(daysBefore, normalized);
  if (typeof tzOffset !== 'string' || !/^[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)$/.test(tzOffset)) throw new Error('场馆时区无效');
  checkSnipeMargin(config.snipeMarginMs);
  return normalized === time ? config : { ...config, release: { ...config.release, time: normalized } };
}

export function loadConfig(): AppConfig {
  ensureDataDir();
  if (!fs.existsSync(CONFIG_PATH)) {
    saveConfig(DEFAULT_CONFIG);
    return structuredClone(DEFAULT_CONFIG);
  }
  const source = fs.readFileSync(CONFIG_PATH, 'utf8');
  let raw: Partial<AppConfig>;
  try { raw = JSON.parse(source); } catch { throw new Error('预约配置 JSON 格式错误'); }
  if (!object(raw) || (raw.plan !== undefined && !object(raw.plan)) ||
      (raw.release !== undefined && !object(raw.release))) throw new Error('预约配置格式错误');
  const config = {
    ...DEFAULT_CONFIG,
    ...raw,
    plan: { ...DEFAULT_CONFIG.plan, ...(raw.plan ?? {}) },
    release: { ...DEFAULT_CONFIG.release, ...(raw.release ?? {}) },
  };
  return validatedConfig(config);
}

export function saveConfig(config: AppConfig): void {
  const checked = validatedConfig(config);
  ensureDataDir();
  const tmp = `${CONFIG_PATH}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(checked, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, CONFIG_PATH);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function loadCredentials(): Credentials | null {
  if (!fs.existsSync(CREDENTIALS_PATH)) return null;
  let raw: Credentials;
  try { raw = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8')); }
  catch { throw new Error('本地登录信息读取失败，请检查文件或重新导入'); }
  if (!object(raw) || typeof raw.xCentreToken !== 'string' || !raw.xCentreToken ||
      typeof raw.c !== 'string' || !raw.c ||
      (raw.accountKey !== undefined && (typeof raw.accountKey !== 'string' || !raw.accountKey))) {
    throw new Error('本地登录信息不完整，请先核对原账号');
  }
  return raw;
}

// 这是提前提醒的时间，不代表服务端规定的有效期。
export const LOGIN_WARNING_MINUTES = 6 * 24 * 60;

export function loginObservedAt(credentials: Credentials, now = Date.now()): number | null {
  const observed = typeof credentials.source === 'string' ? credentials.source.match(/^har@(.+)$/)?.[1] : undefined;
  for (const time of [observed, credentials.updatedAt]) {
    const start = typeof time === 'string' ? Date.parse(time) : NaN;
    if (Number.isFinite(start) && start <= now) return start;
  }
  return null;
}

export function loginAgeMinutes(credentials: Credentials, now = Date.now()): number | null {
  const start = loginObservedAt(credentials, now);
  return start === null ? null : Math.floor((now - start) / 60_000);
}

// CLI、网页、监控可能分属不同进程。先独占临时文件再核对当前会话，改名后才允许下次写入。
function updateCredentials(update: (current: Credentials | null) => Credentials | null): boolean {
  ensureDataDir();
  const tmp = CREDENTIALS_PATH + '.tmp';
  let fd: number;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  let moved = false;
  try {
    try {
      const current = loadCredentials();
      const next = update(current);
      if (!next) return false;
      if (next === current) return true;
      fs.writeFileSync(fd, JSON.stringify(next, null, 2) + '\n');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, CREDENTIALS_PATH);
    moved = true;
    return true;
  } finally {
    if (!moved) fs.rmSync(tmp, { force: true });
  }
}

export function saveCredentials(credentials: Credentials, previous?: Credentials | null): void {
  const saved = updateCredentials(current => {
    if (previous === undefined) return credentials;
    if (current?.xCentreToken !== previous?.xCentreToken) {
      throw new Error('校验期间登录态已变化，未覆盖新登录信息');
    }
    if (!credentials.accountKey || (current?.accountKey && credentials.accountKey !== current.accountKey)) {
      throw new Error('无法确认是原订场账号，未更新登录信息');
    }
    if (current && current.xCentreToken === credentials.xCentreToken) {
      // 重复导入同一登录态，不推迟预警，也不回退校验期间刷新的网关令牌。
      const next = { ...credentials };
      if (current.c !== previous?.c) next.c = current.c;
      if ((loginAgeMinutes(current) ?? -1) >= (loginAgeMinutes(next) ?? -1)) {
        next.source = current.source;
        next.updatedAt = current.updatedAt;
      }
      return next;
    }
    return credentials;
  });
  if (!saved) throw new Error('登录信息正在写入，请稍后再试。若持续失败，请核对是否有未完成的凭据写入。');
}

export function renewGateway(credentials: Credentials): (c: string) => void {
  const { xCentreToken } = credentials;
  let previous = credentials.c;
  return c => {
    if (updateCredentials(current => {
      if (current?.xCentreToken !== xCentreToken || current.c !== previous) return null;
      return { ...current, c };
    })) previous = c;
  };
}

export function bindLoginAccount(credentials: Credentials, accountKey: string): boolean {
  return updateCredentials(current => {
    if (!accountKey || current?.xCentreToken !== credentials.xCentreToken) return null;
    if (current.accountKey) return current.accountKey === accountKey ? current : null;
    return { ...current, accountKey };
  });
}

export function appendOrderLog(record: Record<string, unknown>): void {
  ensureDataDir();
  fs.appendFileSync(ORDER_LOG_PATH, JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n');
}
