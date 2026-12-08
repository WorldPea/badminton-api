import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MatrixCourt, MatrixRow } from './api.ts';
import { select, tileCourt } from './select.ts';

function row(startTime: string, endTime: string, overrides: Partial<MatrixRow> = {}): MatrixRow {
  return {
    startTime,
    endTime,
    inventory: 1,
    price: 8000,
    originPrice: 8000,
    pieceId: 10123,
    reserveId: `rid-${startTime}`,
    commodityId: 'sku-normal',
    mergedCells:
      (Number(endTime.slice(0, 2)) - Number(startTime.slice(0, 2))) * 2 +
      (Number(endTime.slice(3)) - Number(startTime.slice(3))) / 30,
    inSell: 'AVALIABLE_FOR_SALE',
    lock: false,
    overdue: false,
    curUserOrder: null,
    ...overrides,
  };
}

function court(name: string, rows: MatrixRow[]): MatrixCourt {
  return { name, capacity: 6, rowList: rows };
}

const plan = {
  windows: [
    ['10:00', '12:00'],
    ['14:00', '16:00'],
  ] as [string, string][],
  courts: ['B7', 'B6', 'B5'],
  courtsNeeded: 2,
};

test('两个 1 小时格拼成 2 小时', () => {
  const cells = tileCourt(
    court('B7', [row('10:00', '11:00'), row('11:00', '12:00')]),
    ['10:00', '12:00'],
  );
  assert.equal(cells?.length, 2);
  assert.equal(cells?.[1].startTime, '11:00');
});

test('2 小时合并格一次选中', () => {
  const cells = tileCourt(court('B7', [row('20:00', '22:00')]), ['20:00', '22:00']);
  assert.equal(cells?.length, 1);
  assert.equal(cells?.[0].endTime, '22:00');
});

test('中间缺一格就铺不满', () => {
  const cells = tileCourt(
    court('B7', [row('10:00', '11:00'), row('11:00', '12:00', { inventory: 0 })]),
    ['10:00', '12:00'],
  );
  assert.equal(cells, null);
});

test('按场地优先级凑够 2 块场', () => {
  const records = [
    court('B7', [row('10:00', '11:00'), row('11:00', '12:00')]),
    court('B6', [row('10:00', '11:00'), row('11:00', '12:00')]),
    court('B5', [row('10:00', '11:00'), row('11:00', '12:00')]),
  ];
  const selection = select(records, plan);
  assert.ok(selection);
  assert.deepEqual(
    selection.plans.map((p) => p.court),
    ['B7', 'B6'],
  );
  assert.equal(selection.totalPrice, 32000);
  assert.equal(selection.hours, 4);
});

test('当前窗口凑不齐就退到下一个窗口', () => {
  const records = [
    court('B7', [
      row('10:00', '11:00'),
      row('11:00', '12:00', { inventory: 0 }),
      row('14:00', '15:00'),
      row('15:00', '16:00'),
    ]),
    court('B6', [
      row('10:00', '11:00'),
      row('14:00', '15:00'),
      row('15:00', '16:00'),
    ]),
    court('B5', [row('10:00', '11:00')]),
  ];
  const selection = select(records, plan);
  assert.ok(selection);
  assert.deepEqual(selection.window, ['14:00', '16:00']);
});

test('只看到 1 块场就不下单', () => {
  const records = [
    court('B7', [row('10:00', '11:00'), row('11:00', '12:00')]),
    court('B6', []),
    court('B5', []),
  ];
  assert.equal(select(records, plan), null);
});
