import fs from 'node:fs';
import { createApi, type Api } from '../api.ts';
import { CONFIG_PATH, DEFAULT_CONFIG, loadCredentials, type AppConfig } from '../config.ts';
import { LoginExpiredError, MtopClient } from '../mtop.ts';

export type Settings = Pick<AppConfig, 'stadiumId' | 'propertyValueId' | 'release' | 'maxPrice'>;
export type VenueApi = Pick<Api, 'stadiumDetail' | 'matrixPrice'>;

// 每次调用都重新核对开售时刻。不能用缺文件时会落盘的 loadConfig()。
export function readSettings(): Settings {
  let raw: Partial<AppConfig>;
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    raw = {};
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      (raw.release !== undefined && (!raw.release || typeof raw.release !== 'object' || Array.isArray(raw.release)))) {
    throw new Error('无法读取预约规则');
  }
  const { stadiumId, propertyValueId, maxPrice } = { ...DEFAULT_CONFIG, ...raw };
  const { daysBefore, time, tzOffset } = { ...DEFAULT_CONFIG.release, ...raw.release };
  if (![stadiumId, propertyValueId, maxPrice].every(n => Number.isSafeInteger(n) && n > 0) ||
      !Number.isInteger(daysBefore) || daysBefore < 0 || daysBefore > 14 ||
      typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time) ||
      typeof tzOffset !== 'string' || !/^[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)$/.test(tzOffset)) {
    throw new Error('预约规则无效');
  }
  return { stadiumId, propertyValueId, maxPrice, release: { daysBefore, time, tzOffset } };
}

/** 每次只用一份临时凭据。只交出两个查询方法，不跟随跳转、不续签重试、不保存响应中的凭据。 */
export function venueApi(signal: AbortSignal): VenueApi {
  const credentials = loadCredentials();
  if (!credentials) throw new LoginExpiredError('', []);
  const client = new MtopClient({ ...credentials }, {
    retryToken: false,
    transport: async (url, { headers, method }) => {
      if (method !== 'GET') throw new Error();
      const res = await fetch(url, { headers, signal, redirect: 'error' });
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        if (res.status === 401) throw new LoginExpiredError('', []);
        throw new Error();
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > 1024 * 1024) throw new Error();
        chunks.push(chunk);
      }
      return { status: res.status, text: Buffer.concat(chunks).toString('utf8'), setCookies: [] };
    },
  });
  const { stadiumDetail, matrixPrice } = createApi(client);
  return { stadiumDetail, matrixPrice };
}
