import fs from 'node:fs';
import path from 'node:path';
import { createApi } from './api.ts';
import { DATA_DIR, loadConfig, loadCredentials, saveCredentials } from './config.ts';
import { LoginExpiredError, MtopClient } from './mtop.ts';
import { beep, log, notify } from './util.ts';
import { redact } from './core/diagnostics.ts';

/**
 * 登录态寿命探活：定时打一个需要登录的轻接口，成功后追加到 data/token-life.log，
 * 失败时记下 ret 并停止。用来标定 x-centre-token 到底能活多久。
 *
 *   node src/tokenWatch.ts --interval 300 --max-hours 12
 *   node src/tokenWatch.ts --report
 */

const LOG_PATH = path.join(DATA_DIR, 'token-life.log');
/** 观察起点取导入时刻；想复测就从新导入的 credentials 开始算 */
function firstSeen(): number {
  const credentials = loadCredentials();
  const fromSource = credentials?.source?.match(/har@(.+?)Z/);
  if (fromSource) return Date.parse(`${fromSource[1]}Z`);
  return credentials?.updatedAt ? Date.parse(credentials.updatedAt) : Date.now();
}

const FIRST_SEEN = firstSeen();

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const n = Number(process.argv[i + 1]);
  return Number.isFinite(n) ? n : fallback;
}

function append(line: string): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.appendFileSync(LOG_PATH, redact(line) + '\n');
}

function stamp(d = new Date()): string {
  return d.toLocaleString('zh-CN', { hour12: false }).replace(/\//g, '-');
}

async function report(): Promise<void> {
  if (!fs.existsSync(LOG_PATH)) {
    console.log('还没有记录');
    return;
  }
  const lines = fs.readFileSync(LOG_PATH, 'utf8').trim().split('\n');
  console.log(lines.slice(-10).map(redact).join('\n'));
  const ok = lines.filter((l) => l.includes('OK')).length;
  const fail = lines.filter((l) => l.includes('FAIL')).length;
  console.log(`\n共 ${lines.length} 次探测：OK ${ok}，FAIL ${fail}`);
}

async function main(): Promise<void> {
  if (process.argv.includes('--report')) return report();

  const interval = arg('interval', 300) * 1000;
  const maxHours = arg('max-hours', 12);
  const config = loadConfig();
  const deadline = Date.now() + maxHours * 3600_000;

  let attempt = 0;
  while (Date.now() < deadline) {
    attempt++;
    const credentials = loadCredentials();
    if (!credentials) {
      console.log('没有登录态');
      return;
    }
    const client = new MtopClient(credentials, {
      onRenew: (c) => {
        credentials.c = c;
        saveCredentials(credentials);
      },
    });
    const api = createApi(client);
    const started = Date.now();
    try {
      await api.stadiumDetail(config.stadiumId);
      const line = `${stamp()}  OK    ${client.lastLatencyMs}ms`;
      append(line);
      log(`第 ${attempt} 次：${line}`);
    } catch (error) {
      const ret = (error as { ret?: string[] }).ret?.join(',') ?? (error as Error).message;
      // 网络抖动、超时等不代表登录态失效：记一笔继续探，只有确认会话失效才停
      if (!(error instanceof LoginExpiredError)) {
        append(`${stamp()}  ERR   ${ret}`);
        log(`第 ${attempt} 次探测出错（非登录态失效，继续）：${ret}`);
      } else {
        append(`${stamp()}  FAIL  ${ret}`);
        log(`失效：${ret}（从抓包时刻算起 ${((Date.now() - FIRST_SEEN) / 3600_000).toFixed(2)} 小时）`);
        beep();
        notify('登录态失效', `token 存活 ${((Date.now() - FIRST_SEEN) / 3600_000).toFixed(1)} 小时（自导入起）`);
        return;
      }
    }
    const wait = interval - (Date.now() - started);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
  log(`跑满 ${maxHours} 小时仍未失效，继续挂着就再加 --max-hours`);
}

main().catch(() => {
  console.error('登录态探测失败，请检查本地配置和记录目录。');
  process.exit(1);
});
