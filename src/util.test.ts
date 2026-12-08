import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultWatchUntil } from './util.ts';

const H = 3600_000;

test('defaultWatchUntil：离开场还早，截止停在全额退款线前 30 分钟', () => {
  const start = Date.parse('2026-12-12T20:00:00+08:00');
  const now = Date.parse('2026-12-11T09:00:00+08:00');
  assert.equal(defaultWatchUntil(start, now), start - 24.5 * H);
});

test('defaultWatchUntil：已过全额退款线前 30 分钟，盯到开场', () => {
  const start = Date.parse('2026-12-12T20:00:00+08:00');
  const now = Date.parse('2026-12-11T21:00:00+08:00');
  assert.equal(defaultWatchUntil(start, now), start);
});
