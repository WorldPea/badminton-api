import fs from 'node:fs';
import path from 'node:path';
import { createApi, type MatrixCourt } from './api.ts';
import { CONFIG_PATH, DATA_DIR, loadCredentials, type AppConfig } from './config.ts';
import { LoginExpiredError, MtopClient } from './mtop.ts';
import { preopenReport } from './preopenReport.ts';
import { courtCandidates, isPreSellable, type Plan } from './select.ts';
import { fetchTransport } from './transport.ts';
import { addDays, dateFromMs, epochOf, isWeekend, releaseEpoch, sleep } from './util.ts';

export type PreopenSample = {
  date: string;
  releaseAt: number;
  sent: number;
  received: number;
  status: 'ok' | 'incomplete' | 'login' | 'error' | 'open' | 'paused';
  rows?: Record<string, string>;
  inventory?: Record<string, string>;
  candidates?: Record<string, string[]>;
};

const plan: Plan = {
  zoneFirst: true, courtsNeeded: 1,
  courts: ['B7','B6','B5','B4','B3','B2','A7','A6','A5','A4','A3','A2'],
  windows: [['14:00','16:00'],['10:00','12:00'],['12:00','14:00'],['16:00','18:00']],
};
const minute = 60_000;
const interval = 15 * minute;
const wholeHour = (hour: number) => hour + ':00';

export function snapshot(records: MatrixCourt[]): Pick<PreopenSample, 'status' | 'rows' | 'inventory' | 'candidates'> {
  const rows: Record<string, string> = {};
  const inventory: Record<string, string> = {};
  const invalid = { status: 'incomplete' } as const;
  if (records.length !== 20) return invalid;
  for (const court of records) {
    if (!/^(A([1-9]|10)|B[1-7]|V[1-3])$/.test(court.name) || court.name in rows || !Array.isArray(court.rowList)) return invalid;
    const slots = court.rowList.filter(r => r.startTime < '18:00' && r.endTime > '10:00')
      .sort((a, b) => a.startTime.localeCompare(b.startTime));
    if (slots.length !== 8) return invalid;
    for (const [i, r] of slots.entries()) {
      if (r.startTime !== wholeHour(10 + i) || r.endTime !== wholeHour(11 + i) || ![0, 1].includes(r.inventory)) return invalid;
      if (isPreSellable(r) && (!r.reserveId || !Number.isSafeInteger(r.price) || r.price <= 0)) return invalid;
      if (r.inSell === 'AVALIABLE_FOR_SALE') return { status: 'open' };
      if (r.inSell !== 'NO_AVALIABLE_FOR_SALE') return invalid;
    }
    inventory[court.name] = slots.map(r => r.inventory).join('');
    rows[court.name] = slots.map(r => r.curUserOrder ? 'M' : r.lock ? 'L' : r.overdue ? 'X' : r.inventory).join('');
  }
  const candidates: Record<string, string[]> = Object.fromEntries(plan.windows.map(([start]) => [start, []]));
  for (const c of courtCandidates(records, plan, isPreSellable)) candidates[c.window[0]].push(c.court);
  return { status: 'ok', rows, inventory, candidates };
}

// 在预检前留最后一帧。预检和抢场期间不发请求，唤醒后也不追补错过的轮次。
function nextCheck(last: PreopenSample, time: string): number {
  const opening = epochOf(dateFromMs(last.sent), time);
  if (last.sent < opening - 6 * minute) return Math.min(last.sent + interval, opening - 6 * minute);
  if (last.sent < opening + 3 * minute) return opening + 3 * minute;
  return last.sent + interval;
}

export async function monitor(
  dates: string[], dir: string, read: (date: string) => Promise<MatrixCourt[]>,
  now = Date.now, wait = sleep, release: AppConfig['release'] = { daysBefore: 6, time: '07:00:00', tzOffset: '+08:00' },
) {
  if (!dates.length || new Set(dates).size !== dates.length ||
      dates.some(d => !/^\d{4}-\d{2}-\d{2}$/.test(d) || addDays(d, 0) !== d || !isWeekend(d))) {
    throw new Error('目标日期应为周六或周日');
  }
  const base = path.join(dir, dates.join('_'));
  const file = base + '.jsonl';
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const history: PreopenSample[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { history.push(JSON.parse(line)); } catch { /* 中断产生的残行不当作有效观测 */ }
  }
  let separator = text && !text.endsWith('\n') ? '\n' : '';
  const latest = new Map(history.map(row => [row.date, row]));
  const targets = dates.map(date => ({
    date, releaseAt: latest.get(date)?.releaseAt ?? releaseEpoch(date, release.daysBefore, release.time, release.tzOffset),
  }));
  if (release.tzOffset !== '+08:00' || targets.some(t => !Number.isFinite(t.releaseAt))) throw new Error('开售配置无效');

  for (;;) {
    let wake = Infinity;
    let changed = false;
    for (const { date, releaseAt } of targets) {
      const last = latest.get(date);
      if (last?.status === 'open') continue;
      const sent = now();
      const due = last ? Math.min(releaseAt, nextCheck(last, release.time)) : sent;
      if (sent < due) {
        wake = Math.min(wake, due);
        continue;
      }
      const daily = epochOf(dateFromMs(sent), release.time);
      let data: ReturnType<typeof snapshot>;
      if (sent >= releaseAt) data = { status: 'open' };
      else if (sent >= daily - 5 * minute - 10_000 && sent < daily + 3 * minute) data = { status: 'paused' };
      else {
        try {
          data = snapshot(await read(date));
        } catch (error) {
          data = { status: error instanceof LoginExpiredError ? 'login' : 'error' };
        }
      }
      const received = now();
      if (received >= releaseAt) data = { status: 'open' };
      const sample = { date, releaseAt, sent, received, ...data };
      fs.appendFileSync(file, separator + JSON.stringify(sample) + '\n', { mode: 0o600 });
      separator = '';
      history.push(sample);
      latest.set(date, sample);
      changed = true;
      if (sample.status !== 'open') wake = Math.min(wake, releaseAt, nextCheck(sample, release.time));
    }
    if (changed || !fs.existsSync(base + '.md')) {
      fs.writeFileSync(base + '.md.tmp', preopenReport(history, now()), { mode: 0o600 });
      fs.renameSync(base + '.md.tmp', base + '.md');
    }
    if (!Number.isFinite(wake)) return;
    await wait(Math.max(1, wake - now()));
  }
}

async function main() {
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as AppConfig;
  const { stadiumId, propertyValueId } = config;
  await monitor(process.argv.slice(2), path.join(DATA_DIR, 'preopen'), async date => {
    const credentials = loadCredentials();
    if (!credentials) throw new LoginExpiredError('matrix', ['NO_LOGIN']);
    const api = createApi(new MtopClient(credentials, { transport: fetchTransport, timeoutMs: 5000 }));
    const matrix = await api.matrixPrice({ stadiumId, propertyValueId, date });
    return matrix?.records ?? [];
  }, Date.now, sleep, config.release);
}

if (import.meta.main) {
  main().catch(() => {
    console.error('开售前库存监控异常，请检查日期、配置和记录目录。');
    process.exitCode = 1;
  });
}
