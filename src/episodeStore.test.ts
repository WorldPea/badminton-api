import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { runForModel } from './core/permission.ts';
import { createEpisodeStore } from './modules/badminton/agent/episodeStore.ts';
import type { EpisodeEvent } from './episodeEvent.ts';

const profile = 'a'.repeat(64);
const other = 'b'.repeat(64);
const venue = { stadiumId: 1, propertyValueId: 2 };
const day = 86400_000;
const plan = { windows: [['14:00','16:00'],['16:00','18:00']] as [string,string][], courts: ['B7','B6','B4'], courtsNeeded: 2 };
const actual = { courts: ['B6','B4'], window: plan.windows[1] };
function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'episode-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'episodes.local.json');
  let now = Date.parse('2027-01-02T10:00:00+08:00');
  const open = () => createEpisodeStore(file, () => now);
  const store = open();
  const change = (action: 'enable' | 'disable' | 'clear' | 'forget', id?: string, who = profile) =>
    store.manage(who, store.get(who).revision, action, true, id);
  const event = (patch: Partial<EpisodeEvent> = {}): EpisodeEvent => ({
    tag: store.tag(profile, venue)!, at: now, date: '2027-01-09', mode: 'watch',
    plan: { ...plan, maxPrice: 399, allowSingleFallback: true } as typeof plan,
    actual, reason: 'ordered', payment: 'paid', orderRef: 'private-order', ...patch,
  });
  return { store, open, change, event, file, dir, advance: (ms: number) => now += ms };
}

test('经历默认不记录，启用仅影响新任务，停用或清空后迟到结果不能复活', async t => {
  const { store, open, change, event, file } = fixture(t);
  const initial = store.get(profile);
  assert.equal(initial.enabled, false);
  assert.equal(store.tag(profile, venue), undefined);
  assert.equal(store.tag(undefined, venue), undefined);
  assert.equal(fs.existsSync(file), false);
  assert.throws(() => store.manage(profile, initial.revision, 'enable', false));
  assert.throws(() => runForModel(() => change('enable')), /模型不能/);
  assert.equal(fs.existsSync(file), false);
  change('enable');
  assert.throws(() => store.manage(profile, initial.revision, 'clear', true));
  const old = event();
  change('disable');
  change('enable');
  store.record(old);
  await tick();
  assert.equal(store.get(profile).entries.length, 0);
  store.record(event());
  await tick();
  assert.equal(open().get(profile).entries.length, 1);
  const inFlight = event({ orderRef: 'private-two' });
  change('disable');
  assert.equal(store.get(profile).entries.length, 1);
  assert.equal(store.tag(profile, venue), undefined);
  change('clear');
  change('enable');
  store.record(inFlight);
  await tick();
  assert.equal(store.get(profile).entries.length, 0);
});

test('仅白名单摘要落盘，实订与候选分开，按账号场馆隔离，明确查单才能纠正支付未知', async t => {
  const { store, change, event, file, advance } = fixture(t);
  change('enable');
  change('enable', undefined, other);
  store.record({ ...event({ payment:'unknown' }), mobile: 'private-mobile', logs:['private-message'], confirm: true, fast: true } as EpisodeEvent);
  await tick();
  const one = () => store.get(profile).entries[0];
  assert.deepEqual(one().actual, actual);
  assert.deepEqual(one().plan, plan);
  assert.equal(store.get(other).entries.length, 0);
  const raw = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /private|mobile|orderId|orderRef|maxPrice|allowSingleFallback|cardPay|confirm|fast|logs/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const id = one().id;
  const check = (status: string, refundStatus?: string, who = profile, orderId = 'private-order') =>
    store.observe(who, { orderId, status, refundStatus });
  check('PAID', undefined, other);
  check('PAID', undefined, profile, 'unrelated');
  check('UNPAID');
  await tick();
  assert.equal(one().payment, 'unknown');
  const paid = advance(1000);
  check('PAID');
  await tick();
  assert.equal(one().payment, 'paid');
  assert.equal(one().verifiedAt, paid);
  advance(1000);
  check('UNPAID');
  check('PAID', 'PROCESSING');
  await tick();
  assert.equal(one().resolution, 'refunding');
  check('PAID', 'FULLY');
  check('PAID');
  store.record(event({ payment:'unknown' }));
  await tick();
  assert.equal(one().resolution, 'refunded');
  assert.equal(one().id, id);
  assert.equal(store.get(profile).entries.length, 1);
  change('forget', id);
  check('PAID');
  await tick();
  assert.deepEqual(store.get(profile).entries, []);
});

test('同一范围只留最近20次，超过90天真实删除，证据更新不重置保留期', async t => {
  const { store, change, event, advance, file } = fixture(t);
  change('enable');
  for (let i = 0; i < 22; i++) {
    advance(1);
    store.record(event({ orderRef: 'private-' + i, payment:'unpaid' }));
  }
  await tick();
  const entries = store.get(profile).entries;
  assert.equal(entries.length, 20);
  assert.ok(entries[0].recordedAt > entries[19].recordedAt);
  advance(89 * day);
  store.observe(profile, { orderId: 'private-21', status: 'PAID' });
  await tick();
  assert.equal(store.get(profile).entries[0].payment, 'paid');
  advance(day);
  assert.deepEqual(store.get(profile).entries, []);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(entries[0].id));
});

test('摘要写失败不传播、不重试，不覆盖坏文件和已确认结果', async t => {
  const { store, file, dir, change, event } = fixture(t);
  change('enable');
  const initial = fs.readFileSync(file, 'utf8');
  const failure = t.mock.method(fs, 'renameSync', () => { throw new Error('private-error'); });
  assert.doesNotThrow(() => store.record(event()));
  await tick();
  assert.equal(failure.mock.callCount(), 1);
  failure.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), initial);
  assert.equal(fs.readdirSync(dir).length, 1);
  fs.writeFileSync(file, '{"raw":"private"}');
  assert.equal(store.tag(profile, venue), undefined);
  assert.throws(() => store.get(profile), (error: Error) => !/private/.test(error.message));
  assert.equal(fs.readFileSync(file, 'utf8'), '{"raw":"private"}');
});

test('较晚核对的原单回执不被早发晚回的结果覆盖，关闭记录后仍纠正已有原单但不新增', async t => {
  const { store, change, event, advance } = fixture(t);
  change('enable');
  const tag = store.tag(profile, venue)!;
  store.record(event());
  await tick();
  const previous = advance(1);
  store.observe(profile, { orderId:'private-order', status:'PAID', refundStatus:'NONE' }, previous);
  await tick();
  const earlier = advance(1);
  const latest = advance(1);
  store.observe(profile, { orderId:'private-order', status:'PAID', refundStatus:'NONE' }, latest);
  store.observe(profile, { orderId:'private-order', status:'PAID', refundStatus:'PROCESSING' }, earlier);
  await tick();
  const recorded = store.get(profile).entries[0];
  assert.equal(recorded.verifiedAt, latest);
  assert.equal(recorded.resolution, undefined);
  change('disable');
  advance(1);
  store.record(event({ tag, orderRef:'private-two' }));
  store.observe(profile, { orderId:'private-order', status:'PAID', refundStatus:'FULLY' });
  await tick();
  const state = store.get(profile);
  assert.equal(state.enabled, false);
  assert.equal(state.entries.length, 1);
  assert.equal(state.entries[0].resolution, 'refunded');
});

test('经历库被其他进程更新时不覆盖，不删除别人的锁，不影响原始数据', async t => {
  const { store, change, event, file } = fixture(t);
  change('enable');
  store.record(event());
  await tick();
  const before = fs.readFileSync(file,'utf8');
  fs.writeFileSync(file + '.lock', 'occupied');
  assert.throws(() => change('clear'), /保存|更新/);
  store.observe(profile, { orderId:'private-order', status:'CLOSED' });
  await tick();
  assert.equal(fs.readFileSync(file,'utf8'), before);
  assert.equal(fs.readFileSync(file + '.lock','utf8'), 'occupied');
  fs.unlinkSync(file + '.lock');
  const original = fs.readFileSync;
  let raced = false;
  const read = t.mock.method(fs, 'readFileSync', ((name: string, encoding: 'utf8') => {
    const raw = original(name,encoding);
    if (!raced && name === file) {
      raced = true;
      change('clear');
    }
    return raw;
  }) as typeof fs.readFileSync);
  store.observe(profile, {orderId:'private-order',status:'CLOSED'});
  await tick();
  read.mock.restore();
  assert.ok(raced);
  assert.deepEqual(store.get(profile).entries, []);
});
