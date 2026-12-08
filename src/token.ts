import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Credentials } from './mtop.ts';

const HOST = 'h5api.m.taobao.com';

type HarEntry = {
  startedDateTime?: string;
  request?: {
    url?: string;
    headers?: { name: string; value: string }[];
  };
};

/** 让 Proxyman 只导出 h5api 域的 HAR，避免把上百 MB 的其他流量也拉出来 */
export function exportProxymanHar(domain = HOST): string {
  const out = path.join(os.tmpdir(), `badminton-api-${process.pid}-${Date.now()}.har`);
  execFileSync(
    'proxyman-cli',
    ['export-log', '-m', 'domains', '-d', domain, '-f', 'har', '-o', out],
    { stdio: 'pipe', timeout: 120_000 },
  );
  return out;
}

/**
 * 带登录态的乐动力请求：同一个 h5api 域名上还有别的应用（如 mtop.sports.smartsports.*），
 * 它们不带 x-centre-token，不能拿来取凭证，也不能算作「抓到新请求」
 */
function loginRequests(entries: HarEntry[]): HarEntry[] {
  return entries.filter(
    (e) =>
      (e.request?.url ?? '').includes(`${HOST}/h5/`) &&
      (e.request?.headers ?? []).some((h) => h.name.toLowerCase() === 'x-centre-token' && h.value),
  );
}

/** HAR 里最新一条带登录态的 h5api 请求的时间（ISO），用来判断这次导出有没有新鲜请求 */
export function harLatestRequestTime(file: string): string | null {
  const har = JSON.parse(fs.readFileSync(file, 'utf8')) as { log?: { entries?: HarEntry[] } };
  const times = loginRequests(har?.log?.entries ?? [])
    .map((e) => e.startedDateTime ?? '')
    .filter(Boolean)
    .sort();
  return times.length ? times[times.length - 1] : null;
}

export function credentialsFromHar(file: string): Credentials {
  const har = JSON.parse(fs.readFileSync(file, 'utf8')) as { log?: { entries?: HarEntry[] } };
  const hits = loginRequests(har?.log?.entries ?? []);
  if (!hits.length) {
    throw new Error(
      `HAR 里没有 ${HOST} 带 x-centre-token 的请求。先在微信里打开乐动力小程序随便点一下（保证 Proxyman 已对 ${HOST} 开 SSL 解密），再导出。`,
    );
  }

  const last = hits[hits.length - 1] as HarEntry;
  const headers: Record<string, string> = {};
  for (const h of last.request?.headers ?? []) headers[h.name.toLowerCase()] = h.value;

  const url = new URL(last.request?.url ?? '');
  const c = url.searchParams.get('c') ?? '';
  const xCentreToken = headers['x-centre-token'] ?? '';
  const altySsoToken = headers['alty_sso_token'] ?? '';

  if (!xCentreToken) throw new Error('该请求里没有 x-centre-token，换一条再试');
  if (!c) throw new Error('该请求里没有 c 参数，换一条再试');

  return {
    xCentreToken,
    altySsoToken,
    c,
    updatedAt: new Date().toISOString(),
    source: `har@${last.startedDateTime ?? 'unknown'}`,
  };
}
