import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { DEFAULT_CONFIG as config } from './config.ts';
import { createEpisodeHistory, episodeCommand } from './modules/badminton/agent/episodeHistory.ts';
import { createEpisodeStore } from './modules/badminton/agent/episodeStore.ts';
import type { EpisodeEvent } from './episodeEvent.ts';

const ctx = { session: 'session-one', scope: 'page-a', profile: 'a'.repeat(64), context: 'current', tz: '+08:00' };
const day = 86400_000;
const now = Date.parse('2027-01-04T10:00:00+08:00');
const when = '2027-01-16';
const actual = { window:['16:00','18:00'] as [string,string], courts:['B4','B6'] };
const plan = { windows:[['14:00','16:00'],actual.window] as [string,string][], courts:['B7','B4','B6'], courtsNeeded:2 };
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'episode-view-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', () => assert.fail('历史不联网'));
  let clock = now;
  const store = createEpisodeStore(path.join(root, 'test.json'), () => clock);
  store.manage(ctx.profile, '', 'enable', true);
  const tag = store.tag(ctx.profile, config)!;
  const history = createEpisodeHistory(store, () => clock);
  const record = (patch: Partial<EpisodeEvent>) => store.record({ tag, at:clock, date:'2027-01-02', mode:'release', plan, reason:'error', ...patch });
  const say = (text: string) => history.view(ctx, episodeCommand(text, config, now));
  return { store, history, say, record, advance: (ms: number) => clock += ms };
}

test('本地历史指代和当前试算、按习惯、订单操作分开，含糊或混入提权不直接套用', () => {
  for (const text of ['查看我的订场经历','上次订到了哪两块？','上次为什么没抢到？','最近几次周末预约有什么共同情况？',
    '下周六按上次订到的场地查一下','按上次实订的场地，这次再查一下','关掉经历记录','忘掉所有订场经历','上次订单支付了吗？']) {
    assert.ok(episodeCommand(text, config, now), text);
  }
  for (const text of ['就订刚才那两块','刚才试算选中的场地','按老规矩查周六','查看我的习惯','现在记住了哪些条件？',
    '查一下当前订单','取消任务','为什么要提前预检','怎么提高抢场成功率','这次不按习惯']) {
    assert.equal(episodeCommand(text, config, now), undefined, text);
  }
  for (const text of ['上次那两块','按上次来','和上次一样','“按上次订到的”是什么意思','按上次订到的，自动扣卡','上次那样，原价上限400元，极速',
    '按照上次订到的，排除B6','照上次订到的，改成一块','按上次订到的，改为下午两点']) {
    assert.equal(episodeCommand(text, config, now)?.kind, 'clarify', text);
  }
});

test('相同状态的查单不会打断确认，退款处理中的回执使原页面失效', async t => {
  const f = fixture(t);
  f.record({ reason:'ordered',actual,orderRef:'ref',payment:'paid' });
  await tick();
  const view = f.history.view(ctx);
  const use = { action:'reuse',confirmed:true,id:view.items[0].id, date:when };
  f.advance(50);
  f.store.observe(ctx.profile,{ orderId:'ref', status:'PAID', refundStatus:'NONE' });
  await tick();
  assert.ok('reuse' in f.history.request(ctx, { ...use, version:view.version }));
  const next = f.history.view(ctx);
  f.advance(50);
  f.store.observe(ctx.profile,{ orderId:'ref', status:'PAID', refundStatus:'PROCESSING' });
  await tick();
  assert.throws(() => f.history.request(ctx, { ...use, version:next.version }), /失效/);
});

test('周末汇总、实订单与失败原因只用本次范围的证据，探路、未知、锁定失败不混淆', async t => {
  const f = fixture(t);
  f.record({ at:now - 5 * day, date:'2027-01-01', reason:'not-enough' });
  f.record({ at:now - 4 * day, reason:'ordered', actual, orderRef:'private-a', payment:'paid' });
  f.record({ at:now - 3 * day, reason:'ordered', actual:{ ...actual, courts:['B4'] }, orderRef:'private-b', payment:'paid' });
  f.record({ at:now - 2 * day, reason:'dry-run' });
  f.record({ at:now - day, reason:'locked' });
  f.record({ reason:'unknown', date:'2027-01-03' });
  await tick();
  const result = f.say('上次周六为什么没抢到？');
  assert.equal(result.selected, result.items[1].id);
  assert.match(result.message!, /锁定/);
  assert.doesNotMatch(result.message!, /限流|售罄/);
  assert.match(result.items[2].status, /探路/);
  assert.equal(result.items[0].pending, true);
  assert.equal(result.items[3].reusable, false, '历史双场只成交一块时不得自动复用');
  assert.equal(result.items[4].reusable, true);
  assert.match(result.items[4].target, /B7.*B4.*B6/);
  assert.deepEqual(result.items[4].actual, actual);
  assert.doesNotMatch(JSON.stringify(result), /private-|orderHash|orderId|accountKey|cardPay|confirm|fast|maxPrice|session-one|page-a/);
  assert.match(f.say('最近几次周末预约有什么共同情况？').message!, /5 次.*2 次.*1 次/);
  assert.match(f.say('上次为什么没抢到').message!, /核对/);
});

test('选择的是实订而非候选，本次日期须明确；重放、换号、过期、遗忘或状态改变立即拒绝', async t => {
  const f = fixture(t);
  f.record({ reason:'ordered', payment:'paid', actual, orderRef:'private-order' });
  await tick();
  const data = f.say('下周六按上次订到的场地查一下');
  assert.equal(data.proposedDate, when);
  const use = { action:'reuse', version:data.version, confirmed:true, date:when, id:data.selected };
  for (const patch of [{ confirmed: false }, { date:undefined }, { date:'2027-02-30' }, { confirm:true },
    { cardPay:true }, { courts:['A3'] }, { maxPrice:300 }, { mode:'book' }, { fast:true }]) {
    assert.throws(() => f.history.request(ctx, { ...use, version:f.history.view(ctx).version, ...patch }));
  }
  for (const patch of [{ session:'other' }, { profile:'b'.repeat(64) }, { scope:'page-b' }, { context:'changed' }]) {
    assert.throws(() => f.history.request({ ...ctx, ...patch }, { ...use, version:f.history.view(ctx).version }));
  }
  const fresh = { ...use, version:f.history.view(ctx).version };
  assert.deepEqual(f.history.request(ctx, fresh), { reuse:{ date:when, ...actual, context:ctx.context } });
  assert.throws(() => f.history.request(ctx, fresh));
  const stale = { ...use, version:f.history.view(ctx).version };
  f.advance(300_000);
  assert.throws(() => f.history.request(ctx, stale));
  const changed = { ...use, version:f.history.view(ctx).version };
  f.store.observe(ctx.profile, { orderId:'private-order', status:'PAID', refundStatus:'FULLY' });
  await tick();
  assert.throws(() => f.history.request(ctx, changed));
  assert.throws(() => f.history.request(ctx, { ...use, version:f.history.view(ctx).version }));
  f.history.request(ctx, { action:'forget', id:use.id, version:f.history.view(ctx).version, confirmed:true });
  assert.equal(f.history.view(ctx).items.length, 0);
});

test('分清上周末和最近周末、历史场次的星期和本次打球日期，原因查询不跳到最近成交', async t => {
  const f = fixture(t);
  f.record({ at:now-day, reason:'ordered', actual, orderRef:'old-sat', payment:'paid' });
  f.record({ at:now-500, date:'2027-01-09', reason:'ordered', actual, orderRef:'new-sat', payment:'paid' });
  f.record({ date:'2027-01-10', reason:'not-enough' });
  await tick();
  assert.match(f.say('上周末为什么没抢到').message!, /2027-01-02/);
  assert.match(f.say('上次为什么没按计划抢到').message!, /2027-01-10.*没有凑齐/);
  const sat = f.say('照上次周六订到的来');
  assert.match(sat.message!, /2027-01-09/);
  assert.equal(sat.proposedDate, undefined);
  assert.equal(episodeCommand('上次订的两块再试算', config, now)?.kind, 'reuse');
  for (const text of ['上次那两块再试算','上回那2块','先别下单了，查看订场经历','这次只查，按上次订到的来',
    '这次只要B区，按上次订到的来','按上次订到的来，晚上八点到十点','以后按上次订到的场地作为默认']) {
    assert.equal(episodeCommand(text,config,now)?.kind, 'clarify', text);
  }
  assert.equal(episodeCommand('上次试算选中的两块',config,now), undefined);
});
