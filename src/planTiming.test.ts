import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from './config.ts';
import { checkTiming } from './modules/badminton/agent/planTiming.ts';
import type { BookingPlan } from './modules/badminton/agent/planTypes.ts';
import { plain } from './modules/badminton/agent/preferences.ts';
import { questions } from './modules/badminton/agent/prompt.ts';
import { readRequest } from './modules/badminton/agent/semantics.ts';

const now = Date.parse('2026-12-27T10:00:00+08:00');
const scope = '下周六下午两点到四点，B7 一块，';
const check = (content: string, patch: Partial<BookingPlan> = {}) =>
  checkTiming({ operation: 'new', date: '2027-01-02', ...patch }, plain(scope + content), DEFAULT_CONFIG, now);

test('开抢天数与时刻需逐项核对，冒填默认值、漏掉秒数、变更提前量都要追问', () => {
  const patch = { daysBefore: 2, at: '07:30:00' };
  for (const text of ['提前两天早上 7:30 开抢', '提前 2 天，早上七点半', '定时抢，提前两天，开抢时间 07:30']) {
    assert.equal(check(text, patch).question, undefined, text);
    assert.equal(check(text, { at: patch.at }).question, questions.release);
    assert.equal(check(text, { daysBefore: 2 }).question, questions.release);
    assert.equal(check(text, { ...patch, at: '07:00' }).question, questions.release);
  }
  assert.equal(check('提前 3 天早上 7 点开抢', { daysBefore: 2, at: '07:00' }).question, questions.release);
  assert.equal(check('没开售就定时抢', { at: '07:00' }).question, questions.release);
  assert.equal(check('帮我定时抢', { daysBefore: 2 }).question, questions.release);
  assert.equal(check('07:30:15 开抢', { at: '07:30' }).question, questions.release);
  assert.equal(check('07:30:15 开抢', { at: '07:30:15' }).question, undefined);
  assert.equal(check('帮我定时抢场，7:30').question, questions.release);
  assert.equal(check('开抢时间早上 7 点 30 分', { at: '07:30' }).question, undefined);
  assert.equal(check('周五上午七点开抢', { daysBefore: 1, at: '07:00' }).question, undefined);
  assert.equal(check('周五上午七点开抢', { daysBefore: 2, at: '07:00' }).question, questions.release);
});

test('截止时刻按场馆日历换算，剥离明确的任务时刻后仍可核对打球日期和时段', () => {
  const patch = { intervalSeconds: 15, until: '2026-12-28T12:00' };
  for (const text of ['直接捡漏，每 15 秒查一次，盯到明天 12:00', '截止时间 2026-12-28T12:00，间隔十五秒',
    '每隔１５秒刷新，明天中午十二点截止', '捡漏到 12月28日中午，间隔 15 秒']) {
    const { question, remaining } = check(text, patch);
    assert.equal(question, undefined, text);
    const { said } = readRequest([{ role: 'user', content: remaining }], DEFAULT_CONFIG, now);
    assert.deepEqual(said.date?.options, ['2027-01-02']);
    assert.deepEqual(said.window?.options, [['14:00', '16:00']]);
    assert.doesNotMatch(remaining, /截止时间 2026|12:00|秒/);
    for (const wrong of [{ until: patch.until }, { intervalSeconds: 15 }, { ...patch, intervalSeconds: 5 },
      { ...patch, until: '2026-12-28T13:00' }, { ...patch, until: '2026-12-29T12:00' }])
      assert.equal(check(text, wrong).question, questions.watch);
  }
  assert.equal(check('每 12 秒看一次，盯到周五中午', { intervalSeconds: 12, until: '2027-01-01T12:00' }).question, undefined);
  assert.equal(check('盯到明晚八点半', { until: '2026-12-28T20:30' }).question, undefined);
  assert.equal(check('盯到周五下午 1 点 30 分', { until: '2027-01-01T13:30' }).question, undefined);
  assert.equal(check('今天 21:00 截止', { until: '2026-12-27T21:00' }).question, undefined);
  assert.equal(check('直接捡漏', patch).question, questions.watch);
  assert.equal(check('捡漏，间隔 15 秒或 20 秒', { intervalSeconds: 15 }).question, questions.watch);
  assert.equal(check('捡漏，每隔一分钟查一次', { intervalSeconds: 60 }).question, undefined);
  assert.equal(check('捡漏，间隔 1.5 秒', { intervalSeconds: 5 }).question, questions.watch);
  assert.equal(check('捡漏，间隔 5 到 15 秒', { intervalSeconds: 15 }).question, questions.watch);
  assert.equal(check('捡漏，盯到明天晚上').question, questions.watch);
});

test('打球时段和条件分支没有指定任务时刻，不能据此猜测参数', () => {
  for (const text of ['能凑齐就订，差一块就先盯着', '没开售就定时抢', '还未开售就开抢', '按默认截止时间捡漏',
    '没场就帮我盯到有场为止', '没场就轮询捡漏']) {
    assert.equal(check(text).question, undefined);
  }
  for (const content of ['明天 14:00-16:00 定时抢', '后天 14 到 16 点开抢', '后天 14:00 到 16:00 直接捡漏']) {
    const result = checkTiming({ operation: 'new' }, content, DEFAULT_CONFIG, now);
    assert.equal(result.question, undefined);
    assert.equal(result.remaining, content);
  }
});

test('跨年时截止日按场馆当地日期核对，不能用服务器时区代替', () => {
  const instant = Date.parse('2026-12-31T17:30:00Z');
  const plan: BookingPlan = { operation: 'new', mode: 'watch', date: '2027-01-05', until: '2027-01-02T21:00' };
  const text = '捡漏，盯到明天晚上九点';
  assert.equal(checkTiming(plan, text, DEFAULT_CONFIG, instant).question, undefined);
  const config = { ...DEFAULT_CONFIG, release: { ...DEFAULT_CONFIG.release, tzOffset: '+00:00' } };
  assert.equal(checkTiming(plan, text, config, instant).question, questions.watch);
});
