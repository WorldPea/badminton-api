import fs from 'node:fs';
import path from 'node:path';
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
  /** 账户有储值卡时：带卡折扣建单并立即用余额支付（和小程序一致），不用再手动付款 */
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

export function loadConfig(): AppConfig {
  ensureDataDir();
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', { mode: 0o600 });
    return { ...DEFAULT_CONFIG };
  }
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as Partial<AppConfig>;
  return {
    ...DEFAULT_CONFIG,
    ...raw,
    plan: { ...DEFAULT_CONFIG.plan, ...(raw.plan ?? {}) },
    release: { ...DEFAULT_CONFIG.release, ...(raw.release ?? {}) },
  };
}

export function saveConfig(config: AppConfig): void {
  ensureDataDir();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
}

export function loadCredentials(): Credentials | null {
  if (!fs.existsSync(CREDENTIALS_PATH)) return null;
  const raw = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8')) as Credentials;
  if (!raw.xCentreToken || !raw.c) return null;
  return raw;
}

export function saveCredentials(credentials: Credentials): void {
  ensureDataDir();
  fs.writeFileSync(CREDENTIALS_PATH, JSON.stringify(credentials, null, 2) + '\n', {
    mode: 0o600,
  });
}

export function appendOrderLog(record: Record<string, unknown>): void {
  ensureDataDir();
  fs.appendFileSync(ORDER_LOG_PATH, JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n');
}
