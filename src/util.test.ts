import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultWatchUntil, watchAnchorMs, watchCutoffBeforeStartMs } from './util.ts';

const H = 3600_000;
const M = 60_000;
const at = (s: string) => Date.parse(`${s}:00+08:00`);

test('watchCutoffBeforeStartMs：工作日在全额退款线前留 10 分钟，周六日不留', () => {
  assert.equal(watchCutoffBeforeStartMs('2026-12-17'), 24 * H + 10 * M); // 周四
  assert.equal(watchCutoffBeforeStartMs('2026-12-18'), 24 * H + 10 * M); // 周五
  assert.equal(watchCutoffBeforeStartMs('2026-12-12'), 24 * H); // 周六
  assert.equal(watchCutoffBeforeStartMs('2026-12-13'), 24 * H); // 周日
});

test('watchAnchorMs：周六日取时段最后 1 小时的开场，工作日取时段开场', () => {
  assert.equal(watchAnchorMs(at('2026-12-12T10:00'), at('2026-12-12T12:00'), true), at('2026-12-12T11:00'));
  assert.equal(watchAnchorMs(at('2026-12-12T10:00'), at('2026-12-12T11:00'), true), at('2026-12-12T10:00'));
  assert.equal(watchAnchorMs(at('2026-12-17T20:00'), at('2026-12-17T22:00'), false), at('2026-12-17T20:00'));
});

test('defaultWatchUntil：离截止线还早就停在截止线', () => {
  // 周六 10–12：盯到前一天 11:00（最后 1 小时的全额退款线）
  const sat = at('2026-12-12T10:00');
  const anchor = watchAnchorMs(sat, at('2026-12-12T12:00'), true);
  assert.equal(defaultWatchUntil(anchor, watchCutoffBeforeStartMs('2026-12-12'), sat, at('2026-12-10T09:00')), at('2026-12-11T11:00'));
  // 周四 20–22：盯到前一天 19:50
  const thu = at('2026-12-17T20:00');
  assert.equal(defaultWatchUntil(thu, watchCutoffBeforeStartMs('2026-12-17'), thu, at('2026-12-16T09:00')), at('2026-12-16T19:50'));
});

test('defaultWatchUntil：已过截止线，盯到开场', () => {
  const thu = at('2026-12-17T20:00');
  assert.equal(defaultWatchUntil(thu, watchCutoffBeforeStartMs('2026-12-17'), thu, at('2026-12-16T19:55')), thu);
});
