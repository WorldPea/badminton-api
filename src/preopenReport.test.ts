import assert from 'node:assert/strict';
import { test } from 'node:test';
import { preopenReport } from './preopenReport.ts';
import type { PreopenSample } from './preopen.ts';

const T = Date.parse('2026-12-14T00:40:00+08:00');
const release = Date.parse('2026-12-20T07:00:00+08:00');
const all = 'B7 B6 B5 B4 B3 B2 A7 A6 A5 A4 A3 A2'.split(' ');
const courts = [...all, 'B1','A1','A8','A9','A10','V1','V2','V3'];
function sample(minutes: number, rows: Record<string, string> = {}): PreopenSample {
  const received = T + minutes * 60000;
  return {
    date: '2026-12-26', releaseAt: release, sent: received - 300, received, status: 'ok',
    rows: { ...Object.fromEntries(courts.map(c => [c, '11111111'])), ...rows },
    candidates: { '10:00': all, '12:00': all, '14:00': all, '16:00': all },
  };
}
function missed(minutes: number, status: PreopenSample['status']): PreopenSample {
  const { sent, received, releaseAt, date } = sample(minutes);
  return { sent, received, releaseAt, date, status };
}

test('候选按区、时段、场号排在报告中，区分目标场地和全馆', () => {
  const md = preopenReport([sample(0)], T);
  assert.match(md, /2026-12-26/);
  assert.match(md, /2026-12-20 07:00:00/);
  assert.match(md, /48 组/);
  assert.ok(md.indexOf('14:00–16:00') < md.indexOf('10:00–12:00'));
  assert.match(md, /14:00–16:00.*B7、B6、B5、B4、B3、B2.*A7、A6、A5、A4、A3、A2.*12/);
  assert.doesNotMatch(md, /V1|B1|A10/);
  assert.match(md, /仅有首帧/);
});

test('首帧已有空缺不算减少，后续同一次回包的全馆变化合并，区分锁定与恢复', () => {
  const first = sample(0, { B7:'11110011' });
  first.candidates!['14:00'] = all.slice(1);
  const next = sample(15, { B6:'11110011', A1:'11110111', B3:'1111L111' });
  next.candidates!['14:00'] = all.filter(c => c !== 'B6' && c !== 'B3');
  const md = preopenReport([next, first, { ...next, received:T + 30*60000 }], T + 31*60000);
  assert.match(md, /46 组/);
  assert.match(md, /首帧.*无货.*2 格/);
  assert.match(md, /1→0.*3 格.*B6.*A1|1→0.*3 格.*A1.*B6/);
  assert.match(md, /0→1.*2 格.*B7/);
  assert.match(md, /锁定.*1 格.*B3/);
  assert.equal(md.match(/1→0/g)?.length, 1);
  assert.match(md, /00:40:00.*00:55:00/);
  assert.match(md, /14:00–15:00/);
  assert.match(md, /01:10:00/);
});

test('登录异常、缺格和让路不覆盖有效库存，跨过缺测后只报告观察区间', () => {
  const end = sample(60, { B4: '01111111' });
  end.candidates!['10:00'] = all.filter(c => c !== 'B4');
  const md = preopenReport([sample(0), missed(15, 'login'), missed(30, 'incomplete'),
    missed(45, 'paused'), end, missed(75, 'error')], T + 75*60000);
  assert.match(md, /47 组/);
  assert.match(md, /00:40:00.*01:40:00.*缺测/);
  assert.match(md, /登录/);
  assert.match(md, /不完整/);
  assert.match(md, /让路/);
  assert.match(md, /异常/);
  assert.match(md, /1→0.*1 格.*B4/);
  assert.equal(md.match(/1→0/g)?.length, 1);
});

test('不同目标日期互不比较，开售或截止后单独停止，无有效记录不报零库存', () => {
  const md = preopenReport([sample(0), { ...missed(15, 'login'), date:'2026-12-27', releaseAt:release+86400000 },
    { ...missed(30,'open'), received:release }], release);
  const [sat,sun] = md.split('## 2026-12-27');
  assert.match(sat,/已结束/);
  assert.match(sun,/2026-12-21 07:00:00/);
  assert.match(sun,/暂无有效/);
  assert.doesNotMatch(sun,/已结束|0 组/);
  assert.doesNotMatch(md,/1→0|0→1/);
});

test('锁定与原始库存独立比较，保留同日重启或休眠的观察空档', () => {
  const start = sample(0);
  const lock = sample(15, { B4:'1111L111' });
  lock.inventory = start.rows;
  const empty = sample(120, { B4:'1111L111' });
  empty.inventory = { ...start.rows, B4:'11110111' };
  const md = preopenReport([start, lock, empty], T + 120 * 60000);
  assert.match(md, /锁定.*1 格.*B4/);
  assert.match(md, /00:55:00.*02:40:00.*缺测/);
  assert.match(md, /1→0.*1 格.*B4/);
  assert.equal(md.match(/1→0/g)?.length, 1);
});

test('某时段未列出任何候选时仍统计其他时段，首帧只有一份不判断变化', () => {
  const blocked = sample(0, Object.fromEntries(all.map(c => [c, '11110011'])));
  delete blocked.candidates!['14:00'];
  const md = preopenReport([blocked], T);
  assert.match(md, /36 组/);
  assert.match(md, /14:00–16:00.*—.*—.*0/);
  assert.match(md, /首帧.*无货.*24 格/);
  assert.doesNotMatch(md, /1→0|暂无变化/);
});
