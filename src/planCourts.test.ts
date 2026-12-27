import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeCourts } from './modules/badminton/agent/planCourts.ts';
import type { BookingPlan } from './modules/badminton/agent/planTypes.ts';
import { questions } from './modules/badminton/agent/prompt.ts';

const old: BookingPlan = {
  operation: 'new', courts: ['B7', 'B6', 'B4'], courtsNeeded: 2, excludeCourts: ['A9'],
};
const change = (text: string, patch: Partial<BookingPlan> = {}, selected?: string[]) =>
  mergeCourts(old, { operation: 'modify', ...patch }, text, selected);

test('补充场号、数量可分开进行，模型不能自行补上没说的字段', () => {
  const next = mergeCourts(undefined, { operation: 'new' }, '周六订场', undefined);
  assert.ok(typeof next !== 'string');
  assert.equal(next.courts, undefined);
  assert.equal(next.courtsNeeded, undefined);
  const partial = mergeCourts(undefined, { operation: 'new', courts: ['B7', 'B6'] }, '周六按 B7、B6 来', undefined);
  assert.ok(typeof partial !== 'string');
  assert.equal(partial.courtsNeeded, undefined);
  const earlier = { ...partial, operation: 'new' as const };
  const final = mergeCourts(earlier, { operation: 'supplement', courtsNeeded: 2 }, '同时要两块', undefined);
  assert.ok(typeof final !== 'string');
  assert.deepEqual(final.courts, ['B7', 'B6']);
  assert.equal(final.courtsNeeded, 2);
  assert.deepEqual(mergeCourts(earlier, { operation: 'supplement', courtsNeeded: 2 }, '2', undefined), final);
  assert.equal(mergeCourts(undefined, old, '周六订场', undefined), questions.courts);
  assert.equal(mergeCourts(earlier, { operation: 'supplement', courtsNeeded: 1 }, '周六', undefined), questions.courtsNeeded);
});

test('明确排除优先，保留原顺序、数量和历史排除，不改旧草稿', () => {
  const before = structuredClone(old);
  for (const patch of [{}, { excludeCourts: ['B6'] }, { courts: old.courts }, { courts: ['B7', 'B4'] }]) {
    const result = change('Ｂ６ 不要了', patch);
    assert.ok(typeof result !== 'string');
    assert.deepEqual(result.courts, ['B7', 'B4']);
    assert.deepEqual(result.excludeCourts, ['A9', 'B6']);
    assert.equal(result.courtsNeeded, 2);
    const later = { ...result, operation: 'new' as const };
    assert.deepEqual(mergeCourts(later, { operation: 'modify' }, '改到下周日', undefined), result);
    assert.equal(mergeCourts(later, { operation: 'modify', courts: old.courts }, '改到下周日', undefined), questions.courts);
    const restore = mergeCourts(later, { operation: 'modify', courts: ['B6'] }, '再加上 B6', undefined);
    assert.ok(typeof restore !== 'string');
    assert.deepEqual(restore.courts, ['B7', 'B4', 'B6']);
    assert.deepEqual(restore.excludeCourts, ['A9']);
  }
  assert.deepEqual(old, before);
});

test('可显式改场地或顺序，模型不能借调序删场、夹带新场地或改块数', () => {
  for (const [text, courts] of [
    ['把 B6 换成 A3', ['B7', 'A3', 'B4']], ['加上 B2', ['B7', 'B6', 'B4', 'B2']],
    ['B4 优先', ['B4', 'B7', 'B6']], ['顺序反过来', ['B4', 'B6', 'B7']],
    ['只选 B6 和 B4', ['B6', 'B4']], ['去掉 B6，B4 优先', ['B4', 'B7']],
  ] as [string, string[]][]) {
    const next = change(text, { courts });
    assert.ok(typeof next !== 'string', text);
    assert.deepEqual(next.courts, courts);
    assert.equal(next.courtsNeeded, 2);
  }
  for (const [text, courts] of [
    ['B4 优先', ['B4', 'B7']], ['B4 优先', ['B4', 'B6', 'B7']], ['后天', ['B6', 'B7', 'B4']],
    ['B6 不要了', ['B7', 'B4', 'A1']], ['上限改到 400', ['B4']], ['把 A8 换成 B7', ['A8', 'B7']],
  ] as [string, string[]][]) assert.equal(change(text, { courts }), questions.courts);
  assert.equal(change('B6 不要了', { excludeCourts: ['B6', 'B4'] }), questions.courts);
  assert.equal(change('排除 B99', { excludeCourts: ['B99'] }), questions.courts);
  assert.equal(change('B4、B7、B6 是之前的优先顺序吗', { courts: ['B4', 'B7', 'B6'] }), questions.courts);
  for (const text of ['明天', '去掉 B6', '别改成一块', '改成一块或两块', '原价一块不超过 180 元', '一块原价 200 元'])
    assert.equal(change(text, { courtsNeeded: 1 }), questions.courtsNeeded, text);
  const fewer = change('只要一块', { courtsNeeded: 1 });
  assert.ok(typeof fewer !== 'string');
  assert.equal(fewer.courtsNeeded, 1);
  assert.deepEqual(change('改成单场', { courtsNeeded: 1 }), fewer);
  assert.equal(change('日期和时段都要改', { courtsNeeded: 3 }), questions.courtsNeeded);
});

test('区域偏好只在原范围内排序和筛选，不从区域推测新场地', () => {
  const list = { ...old, courts: ['B7', 'A1', 'B4', 'A3'] };
  for (const [text, courts] of [
    ['A 区优先', ['A1', 'A3', 'B7', 'B4']], ['只要 B 区', ['B7', 'B4']], ['去掉 B 区', ['A1', 'A3']],
  ] as [string, string[]][]) {
    const result = mergeCourts(list, { operation: 'modify', courts }, text, undefined);
    assert.ok(typeof result !== 'string', text);
    assert.deepEqual(result.courts, courts);
  }
  assert.equal(mergeCourts(list, { operation: 'modify', courts: ['A1', 'A2'] }, '只要 A 区', undefined), questions.courts);
});

test('只能引用服务端实际选中的场地，后续不残留选中标记', () => {
  const prior = ['B7', 'B4'];
  const result = change('就订刚才那两块', { useSelected: true, courts: old.courts }, prior);
  assert.ok(typeof result !== 'string');
  assert.deepEqual(result.courts, prior);
  assert.equal(result.courtsNeeded, 2);
  assert.equal(result.useSelected, undefined);
  assert.notEqual(result.courts, prior);
  for (const [text, selected] of [
    ['改到周日', prior], ['刚才那两块', undefined], ['刚才那一块', prior], ['这两块', ['B7', 'A9']],
    ['刚才那两块', ['B6', 'B6']], ['刚才那两块', ['B7', 'A1']],
  ] as [string, string[] | undefined][]) assert.equal(typeof change(text, { useSelected: true }, selected), 'string');
});

test('偏好必须有明确依据，撤销时只去掉偏好，显式场地、数量和排除项继续生效', () => {
  for (const text of ['改到周六', '他说按老规矩', '按老规矩是什么意思', '别按老规矩了'])
    assert.equal(change(text, { usePreferences: true }), questions.courts);
  const active = change('还是按老规矩吧', { usePreferences: true });
  assert.ok(typeof active !== 'string');
  assert.equal(active.usePreferences, true);
  const earlier = { ...active, operation: 'new' as const };
  assert.deepEqual(mergeCourts(earlier, { operation: 'modify' }, '改到周日，按默认开售时间', undefined), active);
  assert.equal(mergeCourts(earlier, { operation: 'modify', usePreferences: false }, '改到周六', undefined), questions.courts);
  for (const text of ['习惯别改', '别忽略偏好', '能不能取消偏好', '不撤销习惯', '不按老规矩吗'])
    assert.equal(mergeCourts(earlier, { operation: 'modify', usePreferences: false }, text, undefined), questions.courts, text);
  for (const text of ['不按老规矩了', '别用我的习惯', '跳过偏好', '忽略默认', '撤销习惯']) {
    const result = mergeCourts(earlier, { operation: 'modify', usePreferences: false }, text, undefined);
    assert.ok(typeof result !== 'string', text);
    assert.ok(!result.usePreferences);
    assert.deepEqual(result.courts, old.courts);
    assert.deepEqual(result.excludeCourts, old.excludeCourts);
    assert.equal(result.courtsNeeded, 2);
  }
  const defaults = mergeCourts({ operation: 'new', usePreferences: true }, { operation: 'modify' }, 'B6 不要了', undefined);
  assert.ok(typeof defaults !== 'string');
  assert.equal(defaults.usePreferences, true);
  assert.equal(defaults.courts, undefined);
  assert.equal(defaults.courtsNeeded, undefined);
  assert.deepEqual(defaults.excludeCourts, ['B6']);
});
