import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DATA_DIR, ensureDataDir, type AppConfig } from '../../../config.ts';
import { defineWrite } from '../../../core/permission.ts';
import { loadPreferences, validPreferences, type Preferences } from './preferences.ts';
import type { PreferenceCommand } from './preferenceCommand.ts';

const file = path.join(DATA_DIR, 'preferences.local.json');
const legacy = new URL('../../../../preferences.local.json', import.meta.url);
const invalid = '请核对常用场号、块数和整点时段。块数不能多于场地数，只能保存这四项设置。';
const stale = '习惯或登录范围已有变化，请重新读取后再核对。';
const expired = '本次修改已取消或过期，请重新核对。';
const badRequest = '习惯管理请求无效。';
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

type Store = { format: 1; imported: boolean; profiles: Record<string, Preferences> };
type Context = { id: string; profile: string; scope: string };
type Proposal = { id: string; next: Preferences; importing?: boolean };
type Pending = Proposal & { profile: string; version: string; expiresAt: number };
type View = { preferences: Preferences; version: string; canImport: boolean; proposal?: Proposal; message?: string };

export function preferenceKey(account: string, config: Pick<AppConfig, 'stadiumId' | 'propertyValueId'>) {
  return digest(['badminton', account, config.stadiumId, config.propertyValueId]);
}

function readStore(): Store {
  try {
    const db: Store = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (db?.format !== 1 || typeof db.imported !== 'boolean' || Object.keys(db).length !== 3 ||
        !db.profiles || typeof db.profiles !== 'object' || Array.isArray(db.profiles) ||
        !Object.entries(db.profiles).every(([key, value]) => /^[0-9a-f]{64}$/.test(key) && validPreferences(value)))
      throw new Error();
    return db;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { format: 1, imported: false, profiles: {} };
    throw new Error('常用习惯文件暂不可读或格式错误，未覆盖原文件。');
  }
}

export function readPreferences(profile: string | undefined): Preferences | undefined {
  return profile ? readStore().profiles[profile] : undefined;
}

export function hasPreferences(profile: string | undefined) {
  try {
    return Object.keys(readPreferences(profile) ?? {}).length > 0;
  } catch {
    return false;
  }
}

function readLegacy() {
  const values = loadPreferences(legacy);
  if (!values || !Object.keys(values).length) throw new Error('没有可导入的旧习惯。');
  return values;
}

function view(db: Store, { profile, scope }: Context): View {
  const preferences = db.profiles[profile] ?? {};
  const version = digest([scope, profile, preferences, db.imported]);
  return { preferences, version, canImport: !db.imported && fs.existsSync(legacy) };
}

// 同一服务进程同步复核、合并和原子替换。只修改当前账号与场馆的四项偏好。
const save = defineWrite({
  name: '保存订场习惯',
  rules: { preferences: { required: true, denied: '请先核对并确认本次习惯修改。' } },
  run: ({ context, change }: { context: Context; change: Pending }) => {
    const db = readStore();
    if (view(db, context).version !== change.version) throw new Error(stale);
    if (change.importing) {
      if (db.imported || !isDeepStrictEqual(change.next, readLegacy())) throw new Error(stale);
      db.imported = true;
    }
    const clearing = !Object.keys(change.next).length;
    if (clearing) delete db.profiles[context.profile];
    else db.profiles[context.profile] = change.next;
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      ensureDataDir();
      fs.writeFileSync(tmp, JSON.stringify(db, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
      fs.renameSync(tmp, file);
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch { /* 不暴露本机路径。 */ }
      throw new Error('习惯保存失败，请重新读取后核对。');
    }
    return { ...view(db, context), message: clearing ? '已清空当前账号在本馆的习惯。' : '已保存常用习惯，当前订场条件不变。' };
  },
});

export function createPreferenceManager() {
  // 每个网页对话最多保留一个短期提议，确认时不再接收客户端传回的偏好值。
  const pending = new Map<string, Pending>();
  function propose(context: Context, before: View, next: unknown, importing = false): View {
    pending.delete(context.id);
    if (!validPreferences(next)) throw new Error(invalid);
    if (!importing && isDeepStrictEqual(next, before.preferences)) return { ...before, message: '常用习惯没有变化。' };
    const now = Date.now();
    for (const [id, item] of pending) if (item.expiresAt <= now) pending.delete(id);
    if (pending.size >= 100) pending.delete(pending.keys().next().value!);
    const proposal = { id: randomUUID(), next, ...(importing ? { importing: true } : {}) };
    pending.set(context.id, { ...structuredClone(proposal), profile: context.profile, version: before.version, expiresAt: now + 5 * 60_000 });
    return { ...before, proposal };
  }

  function command(context: Context, command: Extract<PreferenceCommand, { kind: 'view' | 'edit' | 'remove' }>): View {
    const before = view(readStore(), context);
    if (command.kind === 'view') return before;
    if (command.kind === 'edit') return propose(context, before, { ...before.preferences, ...command.patch });
    const next = { ...before.preferences };
    if (command.field === 'all') return propose(context, before, {});
    delete next[command.field];
    return propose(context, before, next);
  }

  function request(context: Context, { action, ...body }: Record<string, unknown>): View {
    const only = (...keys: string[]) => Object.keys(body).length === keys.length && keys.every(key => Object.hasOwn(body, key));
    if (action === 'save' || action === 'cancel') {
      if (!(action === 'save' ? only('proposalId', 'confirmed') : only('proposalId'))) throw new Error(badRequest);
      const change = pending.get(context.id);
      if (!change || change.id !== body.proposalId) throw new Error(expired);
      pending.delete(context.id);
      if (change.expiresAt <= Date.now()) throw new Error(expired);
      if (action === 'cancel') return view(readStore(), context);
      const permit = save.authorize({ preferences: body.confirmed === true });
      const saved = save.execute(permit, { context, change });
      // 另一页保存又改回原值，也必须重新核对，不能确认早先的提议。
      for (const [id, item] of pending) if (item.profile === context.profile) pending.delete(id);
      return saved;
    }
    const before = view(readStore(), context);
    if (action === 'view' && only()) return before;
    if (body.version !== before.version) throw new Error(stale);
    if (action === 'preview' && only('version', 'preferences')) return propose(context, before, body.preferences);
    if (action === 'import' && only('version', 'belongsHere') && body.belongsHere === true && before.canImport)
      return propose(context, before, readLegacy(), true);
    throw new Error(badRequest);
  }
  return { request, command, discard: (id: string) => pending.delete(id) };
}
