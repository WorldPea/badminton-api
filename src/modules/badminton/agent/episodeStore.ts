import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { OrderInfo } from '../../../api.ts';
import { DATA_DIR, type AppConfig } from '../../../config.ts';
import { defineWrite } from '../../../core/permission.ts';
import type { EpisodeEvent, EpisodeTag } from '../../../episodeEvent.ts';
import type { BookingChoice } from '../../../select.ts';
import { validCourts, validDate, validWindow } from './draft.ts';

const maxAge = 90 * 86400_000;
const limit = 20;
const keyPattern = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const digest = (profile: string, ref: string) => createHash('sha256').update(profile + '/' + ref).digest('hex');
const corrupt = '订场经历暂不可用，请核对记录文件。';
type Resolution = 'closed' | 'refunded' | 'refunding' | 'refund-check';
type Evidence = 'execution' | 'receipt' | 'lookup' | 'closed' | 'refund';
export type Episode = Pick<EpisodeEvent, 'date' | 'mode' | 'plan' | 'actual' | 'reason' | 'payment'> & {
  id: string; recordedAt: number; verifiedAt: number; evidence: Evidence;
  orderHash?: string; resolution?: Resolution;
};
type Profile = { enabled: boolean; generation: string; revision: string; entries: Episode[] };
type Database = { format: 1; profiles: Record<string, Profile> };
type Action = 'enable' | 'disable' | 'forget' | 'clear';
type Receipt = Pick<OrderInfo, 'orderId' | 'status'> & Partial<Pick<OrderInfo, 'refundStatus'>>;
type Venue = Pick<AppConfig, 'stadiumId' | 'propertyValueId'>;
const empty = (): Profile => ({ enabled: false, generation: '', revision: '', entries: [] });

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (v: object, keys: string[]) => Object.keys(v).every(k => keys.includes(k));
const validChoice = (c: BookingChoice) => object(c) && only(c, ['window','courts']) && validWindow(c.window) && validCourts(c.courts);

function validEntry(e: Episode) {
  if (!object(e) || !only(e, ['id','recordedAt','verifiedAt','evidence','date','mode','plan','actual','reason','payment','resolution','orderHash']) ||
      typeof e.id !== 'string' || !uuid.test(e.id) || !Number.isSafeInteger(e.recordedAt) || e.recordedAt < 0 ||
      !Number.isSafeInteger(e.verifiedAt) || e.verifiedAt < e.recordedAt || !Number.isFinite(new Date(e.verifiedAt).getTime()) ||
      !validDate(e.date) || !['immediate','watch','release'].includes(e.mode) ||
      !['execution','receipt','lookup','closed','refund'].includes(e.evidence) ||
      !['ordered','dry-run','already-booked','all-started','not-on-sale','not-enough','over-price','cancelled',
        'taken','locked','refused','limited','risk','network','login','unknown','interrupted','error'].includes(e.reason)) return false;
  const p = e.plan;
  if (!object(p) || !only(p, ['courts','windows','courtsNeeded','choices','zoneFirst']) ||
      !validCourts(p.courts) || !Number.isInteger(p.courtsNeeded) || p.courtsNeeded < 1 || p.courtsNeeded > p.courts.length ||
      !Array.isArray(p.windows) || !p.windows.length || !p.windows.every(validWindow) ||
      (p.zoneFirst !== undefined && p.zoneFirst !== true) ||
      (p.choices !== undefined && (!Array.isArray(p.choices) || !p.choices.length || !p.choices.every(validChoice)))) return false;
  if (e.reason !== 'ordered') return e.actual === undefined && e.payment === undefined && e.orderHash === undefined &&
    e.resolution === undefined && e.evidence === 'execution';
  const a = e.actual;
  return !!a && validChoice(a) && typeof e.orderHash === 'string' && keyPattern.test(e.orderHash) &&
    ['paid','unpaid','unknown'].includes(e.payment ?? '') &&
    (e.resolution === undefined || ['closed','refunded','refunding','refund-check'].includes(e.resolution)) &&
    a.courts.length <= p.courtsNeeded && a.courts.every(c => p.courts.includes(c)) && p.windows.some(w => w.join() === a.window.join()) &&
    (!p.choices || p.choices.some(c => c.window.join() === a.window.join() && c.courts.join() === a.courts.join()));
}

function copyChoice({ window, courts }: BookingChoice): BookingChoice {
  return { window: [...window], courts: [...courts] };
}

/** 不复制原始任务、订单、授权、价格、日志或错误文案。原单只在本范围内用摘要做相等判断。 */
function project(event: EpisodeEvent): Episode {
  const { tag, at, date, mode, plan, reason } = event;
  const item: Episode = {
    id: randomUUID(), recordedAt: at, verifiedAt: at, date, mode, reason, evidence: 'execution',
    plan: {
      courts: [...plan.courts], courtsNeeded: plan.courtsNeeded, windows: structuredClone(plan.windows),
      ...(plan.zoneFirst ? { zoneFirst: true } : {}), ...(plan.choices ? { choices: plan.choices.map(copyChoice) } : {}),
    },
  };
  if (reason === 'ordered' && event.actual && event.orderRef) {
    item.actual = copyChoice(event.actual);
    item.payment = event.payment ?? 'unknown';
    item.orderHash = digest(tag.profile, event.orderRef);
    item.evidence = 'receipt';
  }
  if (!validEntry(item)) throw new Error(corrupt);
  return item;
}

export function canReference(item: Episode) {
  return item.reason === 'ordered' && item.payment === 'paid' && !item.resolution &&
    item.actual?.courts.length === item.plan.courtsNeeded && item.plan.courtsNeeded <= 4;
}

export function createEpisodeStore(file = path.join(DATA_DIR, 'episodes.local.json'), now = () => Date.now()) {
  const missed = new Set<string>();
  // 查单命令可与网页同时运行。先独占文件再核对原文，旧快照不能覆盖另一进程刚完成的遗忘。
  function write(db: Database, before: string | undefined) {
    const temp = file + '.' + randomUUID() + '.tmp';
    const lock = file + '.lock';
    let acquired = false;
    const content = JSON.stringify(db) + '\n';
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
      acquired = true;
      if ((fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined) !== before) throw new Error();
      fs.writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    } catch {
      try { fs.rmSync(temp, { force: true }); } catch { /* 不回显路径 */ }
      throw new Error('无法保存订场经历，请重新读取后核对。');
    } finally {
      if (acquired) try { fs.unlinkSync(lock); } catch { /* 不重试已经完成的写入 */ }
    }
    return content;
  }

  function read(prune = true) {
    let db: Database;
    let before: string | undefined;
    try {
      before = fs.readFileSync(file, 'utf8');
      db = JSON.parse(before);
      if (!object(db) || db.format !== 1 || !object(db.profiles) || !only(db, ['format','profiles'])) throw new Error();
      for (const [key, p] of Object.entries(db.profiles)) {
        if (!keyPattern.test(key) || !object(p) || !only(p, ['generation','revision','enabled','entries']) ||
            typeof p.generation !== 'string' || !uuid.test(p.generation) || typeof p.revision !== 'string' ||
            !uuid.test(p.revision) || typeof p.enabled !== 'boolean' ||
            !Array.isArray(p.entries) || !p.entries.every(validEntry)) throw new Error();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(corrupt);
      db = { format: 1, profiles: {} };
    }
    const commit = () => { before = write(db, before); };
    if (!prune) return { db, commit };
    let pruned = false;
    for (const p of Object.values(db.profiles)) {
      const kept = p.entries.filter(e => e.recordedAt > now() - maxAge).slice(0, limit);
      if (kept.length !== p.entries.length) {
        p.entries = kept;
        p.revision = randomUUID();
        pruned = true;
      }
    }
    if (pruned) commit();
    return { db, commit };
  }

  const manage = defineWrite({
    name: '管理订场经历',
    rules: { history: { required: true, denied: '请先确认如何处理订场经历。' } },
    run: ({ profile, revision, action, id }: { profile: string; revision: string; action: Action; id?: string }) => {
      const { db, commit } = read();
      const p = db.profiles[profile] ?? empty();
      if (!keyPattern.test(profile) || p.revision !== revision) throw new Error('订场经历已变化，请重新查看。');
      if (action === 'forget') {
        if (!id || !p.entries.some(e => e.id === id)) throw new Error('该经历已失效。');
        p.entries = p.entries.filter(e => e.id !== id);
      } else {
        if (action === 'clear') p.entries = [];
        else if (action === 'enable' || action === 'disable') p.enabled = action === 'enable';
        else throw new Error('无法识别本次操作。');
        p.generation = randomUUID();
      }
      p.revision = randomUUID();
      db.profiles[profile] = p;
      commit();
      if (action === 'clear') missed.delete(profile);
      return p;
    },
  });

  // 收尾延至本轮事件循环之后。写入失败不能改变交易结果或触发重试。
  function later(profile: string, apply: (state: Profile) => boolean | 'verified') {
    setImmediate(() => {
      try {
        const { db, commit } = read();
        const p = db.profiles[profile];
        const changed = p && apply(p);
        if (!changed) return;
        if (changed !== 'verified') p.revision = randomUUID();
        commit();
      } catch { missed.add(profile); }
    });
  }

  return {
    get(profile: string) { return read().db.profiles[profile] ?? empty(); },
    missed(profile: string) { return missed.has(profile); },
    manage(profile: string, revision: string, action: Action, confirmed: boolean, id?: string) {
      return manage.execute(manage.authorize({ history: confirmed === true }), { profile, revision, action, id });
    },
    tag(profile: string | undefined, { stadiumId, propertyValueId }: Venue): EpisodeTag | undefined {
      if (!profile) return;
      try {
        const p = read(false).db.profiles[profile];
        if (p?.enabled) return { profile, generation: p.generation, stadiumId, propertyValueId };
      } catch { missed.add(profile); }
    },
    record(event: EpisodeEvent) {
      const { profile, generation } = event.tag;
      try {
        const item = project(event);
        later(profile, p => {
          if (!p.enabled || p.generation !== generation || item.recordedAt <= now() - maxAge || item.recordedAt > now() ||
              (item.orderHash && p.entries.some(e => e.orderHash === item.orderHash))) return false;
          p.entries = [item, ...p.entries].sort((a, b) => b.recordedAt - a.recordedAt).slice(0, limit);
          return true;
        });
      } catch { missed.add(profile); }
    },
    observe(profile: string | undefined, order: Receipt, at = now(), evidence: Evidence = 'lookup') {
      if (!profile || typeof order.orderId !== 'string' || !order.orderId || !Number.isSafeInteger(at) || at > now()) return;
      const { status, refundStatus } = order;
      const hash = digest(profile, order.orderId);
      later(profile, p => {
        const e = p.entries.find(x => x.orderHash === hash);
        if (!e || e.verifiedAt > at || e.resolution === 'refunded' || e.resolution === 'closed') return false;
        const old = e.payment;
        const previous = e.resolution;
        if (refundStatus === 'FULLY') e.resolution = 'refunded';
        else if (status === 'CLOSED') e.resolution = 'closed';
        else if (status === 'PAID') {
          e.payment = 'paid';
          if (refundStatus === 'PROCESSING') e.resolution = 'refunding';
          else if (refundStatus && refundStatus !== 'NONE') e.resolution = 'refund-check';
          else if (previous) return false;
        } else return false;
        const same = old === e.payment && previous === e.resolution;
        if (same && e.evidence === evidence && e.verifiedAt === at) return false;
        e.verifiedAt = at;
        e.evidence = evidence;
        // 相同结果的轮询仅推进核实时间，避免使用户正在核对的选项失效。
        return same ? 'verified' : true;
      });
    },
  };
}
