import type { MatrixData, StadiumDetail } from '../api.ts';
import { hasSensitive } from '../core/client.ts';
import { ToolRegistry, ToolRejectedError, type ToolParameters } from '../core/registry.ts';
import type { JsonObject } from '../core/types.ts';
import { LoginExpiredError, MtopError } from '../mtop.ts';
import { isBookable } from '../select.ts';
import { addDays, dateFromMs, epochOf, formatMs, money, watchCutoffBeforeStartMs } from '../util.ts';
import type { Settings, VenueApi } from './venue.ts';

export type Dependencies = {
  settings: () => Settings;
  api: (signal: AbortSignal) => VenueApi;
  now?: () => number;
};

export type Reply = { text: string; isError?: boolean };
const failure = (text: string): Reply => ({ text, isError: true });
const paused = '抢场时段暂停查询';
const intervalMs = 3000;
const cacheMs = 30_000;
const dayMs = 86_400_000;
const courts = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10',
  'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'V1', 'V2', 'V3'];
const hours = Array.from({ length: 16 }, (_, i) => String(i + 8).padStart(2, '0') + ':00');

function rules({ release, maxPrice }: Settings): string {
  // 用周一和周日取共享的捡漏截止规则。
  const duration = (date: string) => {
    const minutes = watchCutoffBeforeStartMs(date) / 60_000;
    return Math.floor(minutes / 60) + ' 小时' + (minutes % 60 ? ` ${minutes % 60} 分钟` : '');
  };
  return [
    '每次选一个连续整点时段，每块全程同场，需凑足指定块数。任务默认只探路，自动建单和扣卡须分别确认。',
    `本机默认提前 ${release.daysBefore} 天 ${release.time}（UTC${release.tzOffset}）开抢，原价上限 ${money(maxPrice)}。`,
    `捡漏默认工作日在开场前 ${duration('2024-01-01')} 截止，周末按最后一小时开场前 ${duration('2024-01-07')} 截止。已过默认截止则盯到开场。`,
  ].join('\n');
}

function stadium({ name, address, workdayTime, weekendTime }: StadiumDetail): string {
  const place = (v: string) => typeof v === 'string' && /^[\p{Script=Han}a-zA-Z0-9 ·、,.，。()（）#-]{1,160}$/u.test(v) &&
    !hasSensitive(v) && !/\d{7}|[a-zA-Z0-9_-]{24}|token|reserveId/i.test(v);
  const hours = (v: string) => typeof v === 'string' && /^[0-9:：~～—至 ,，-]{1,48}$/.test(v) && !/\d{3}/.test(v);
  if (!place(name) || !place(address) || !hours(workdayTime) || !hours(weekendTime)) throw new Error();
  return `${name}\n${address}\n工作日 ${workdayTime}\n周末 ${weekendTime}`;
}

type Slot = { court: string; start: string; end: string; bookable: boolean; original: number };

function inventory({ records }: MatrixData): Slot[] {
  if (!Array.isArray(records) || records.length > courts.length) throw new Error();
  return records.flatMap(({ name, rowList }) => {
    if (!courts.includes(name) || !Array.isArray(rowList) || rowList.length > 48) throw new Error();
    return rowList.map(row => {
      const { startTime: start, endTime: end, originPrice: original } = row;
      if (![start, end].every(t => typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t)) ||
          start >= end || !Number.isSafeInteger(original) || original < 0 || original > 9999999) throw new Error();
      return { court: name, start, end, bookable: isBookable(row), original };
    });
  });
}

function grid(slots: Slot[], { date, court, startTime, endTime }: JsonObject): string {
  const rows = new Map<string, Map<string, string>>();
  const columns = new Set<string>();
  for (const slot of slots) {
    if (court && slot.court !== court) continue;
    if (typeof startTime === 'string' && typeof endTime === 'string' && (slot.start < startTime || slot.end > endTime)) continue;
    const key = slot.start + '-' + slot.end;
    columns.add(key);
    const row = rows.get(slot.court) ?? new Map();
    row.set(key, (slot.bookable ? '可订' : '不可订') + money(slot.original));
    rows.set(slot.court, row);
  }
  if (!rows.size) return `${date} 没有匹配的场次数据。`;
  const times = [...columns].sort();
  return [`${date} 原价（— 表示无数据）`, ['场地', ...times].join(' | '),
    ...[...rows].map(([name, row]) => [name, ...times.map(t => row.get(t) ?? '—')].join(' | '))].join('\n');
}

// 按每天的暂停起点取模，开售时刻靠近午夜时也能覆盖前一天或后一天。
function untilPause(now: number, { time, tzOffset }: Settings['release']): number {
  const start = epochOf(dateFromMs(now, tzOffset), time, tzOffset) - 20 * 60_000;
  const elapsed = (now - start + dayMs) % dayMs;
  return elapsed < 30 * 60_000 ? 0 : dayMs - elapsed;
}

export function createQueries({ api, settings, now = Date.now }: Dependencies) {
  const cache = new Map<string, { at: number; slots: Slot[] }>();
  let busy = false;
  let next = 0;

  // 两种上游访问共享一个名额。即使请求方已断开，也等底层真正结束才释放。
  async function query(args: JsonObject | undefined, signal: AbortSignal): Promise<Reply> {
    const { release, stadiumId, propertyValueId } = settings();
    const at = now();
    const date = args?.date;
    if (args) {
      const today = dateFromMs(at, release.tzOffset);
      const { startTime, endTime } = args;
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today || date > addDays(today, 6) ||
          !Number.isFinite(Date.parse(date)) || addDays(date, 0) !== date ||
          ((startTime !== undefined || endTime !== undefined) &&
            !(typeof startTime === 'string' && typeof endTime === 'string' && startTime < endTime))) {
        throw new ToolRejectedError('日期或时段无效', 'arguments');
      }
    }
    const remaining = untilPause(at, release);
    if (!remaining) return failure(paused);
    const key = `${stadiumId}/${propertyValueId}/${date}`;
    const stamp = (ms: number) => `数据时间 ${formatMs(ms, release.tzOffset)}（UTC${release.tzOffset}）`;
    for (const [k, value] of cache) if (at < value.at || at - value.at >= cacheMs) cache.delete(k);
    const hit = cache.get(key);
    if (args && hit) return { text: `${stamp(hit.at)}，缓存\n${grid(hit.slots, args)}` };
    if (busy || at < next) return failure('查询频繁，请稍后再试。');

    signal.throwIfAborted();
    busy = true;
    next = at + intervalMs;
    const stop = AbortSignal.timeout(remaining);
    const combined = AbortSignal.any([signal, stop]);
    try {
      const reader = api(combined);
      combined.throwIfAborted();
      // 读凭据期间也可能跨过暂停起点。
      const sent = now();
      if (!untilPause(sent, release)) return failure(paused);
      next = sent + intervalMs;
      if (!args) {
        const info = await reader.stadiumDetail(stadiumId);
        combined.throwIfAborted();
        return { text: stadium(info) };
      }
      const data = await reader.matrixPrice({ date: date as string, stadiumId, propertyValueId });
      combined.throwIfAborted();
      const slots = inventory(data);
      const received = now();
      cache.set(key, { at: received, slots });
      return { text: `${stamp(received)}\n${grid(slots, args)}` };
    } catch (error) {
      if (stop.aborted) return failure(paused);
      if (error instanceof LoginExpiredError || (error instanceof MtopError && /TOKEN_(ILLEGAL|EMPTY|EXOIRED|EXPIRED)/.test(error.ret.join()))) {
        return failure('登录状态失效，请联系服务所有者。');
      }
      return failure('场馆查询失败。');
    } finally {
      busy = false;
    }
  }

  return { query, rules: () => ({ text: rules(settings()) }) };
}

const none: ToolParameters = { type: 'object', properties: {}, required: [], additionalProperties: false };

export const registry = new ToolRegistry<ReturnType<typeof createQueries>, Reply>('mcpServer', [
  { name: 'getStadiumInfo', level: 'read', description: '查询场馆名称、地址和营业时间', parameters: none,
    run: (_, queries, signal) => queries.query(undefined, signal) },
  { name: 'getBookingRules', level: 'read', description: '查看预约限制、默认开售和捡漏规则', parameters: none,
    run: (_, queries) => queries.rules() },
  { name: 'queryAvailableCourts', level: 'read', description: '按日期查询各场地时段的可订状态和原价，起止时间须同时提供或同时省略',
    parameters: {
      type: 'object', required: ['date'], additionalProperties: false,
      properties: {
        date: { type: 'string', minLength: 10, maxLength: 10, description: 'YYYY-MM-DD，场馆当地今天起共七天' },
        startTime: { type: 'string', enum: hours.slice(0, -1), description: '起始整点 HH:mm' },
        endTime: { type: 'string', enum: hours.slice(1), description: '结束整点 HH:mm' },
        court: { type: 'string', enum: courts, description: '只查一块场地，如 B7' },
      },
    },
    run: ({ args }, queries, signal) => queries.query(args, signal) },
]);
