import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MatrixCourt, MatrixRow } from './api.ts';
import { select, tileCourt, type Plan } from './select.ts';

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

test('区域优先只作用于单块场，同一区先选时段，再按用户顺序选场', () => {
  const records = [
    court('A7', [row('10:00', '12:00')]),
    court('B7', [row('14:00', '16:00')]),
    court('B3', [row('14:00', '16:00')]),
  ];
  const one = { ...plan, courts: ['A7', 'B3', 'B7'], courtsNeeded: 1, zoneFirst: true };
  assert.equal(select(records, one)?.plans[0].court, 'B3');
  assert.equal(select(records, { ...one, zoneFirst: false })?.plans[0].court, 'A7');
  records[1].rowList.push(row('10:00', '12:00'));
  assert.equal(select(records, one)?.plans[0].court, 'B7');
  const two = select(records, { ...one, courtsNeeded: 2 });
  assert.deepEqual(two?.plans.map((p) => p.court), ['A7', 'B7']);
});

test('重复场地不能拼出两块场', () => {
  const records = [court('B7', [row('10:00', '12:00')])];
  assert.equal(select(records, { ...plan, courts: ['B7', 'B7'] }), null);
});

test('空时段、重复场次编号和无效价格均不可用于建单', () => {
  const full = court('B7', [row('10:00', '11:00'), row('11:00', '12:00', { reserveId: 'rid-10:00' })]);
  assert.equal(tileCourt(full, ['10:00', '10:00']), null);
  assert.equal(tileCourt(full, ['10:00', '12:00']), null);
  assert.equal(tileCourt(court('B7', [row('10:00', '12:00', { price: NaN })]), ['10:00', '12:00']), null);
});

test('单场首选超过原价上限时，在同区尝试其余合格场地', () => {
  const records = [
    court('B7', [row('10:00', '12:00', { price: 10001 })]),
    court('B6', [row('10:00', '12:00', { price: 10000 })]),
  ];
  const one = { ...plan, courtsNeeded: 1 };
  assert.equal(select(records, one, 10000)?.plans[0].court, 'B6');
  assert.equal(select(records, one, 9999), null);
});

test('区域优先的单场计划仅选允许场地和完整的整点两小时', () => {
  const records = [
    court('B1', [row('10:00', '12:00')]),
    court('A8', [row('10:00', '12:00')]),
    court('B3', [row('11:00', '12:00'), row('13:30', '15:30')]),
  ];
  const windows: [string, string][] = [['10:00', '12:00'], ['11:00', '12:00'], ['13:30', '15:30']];
  assert.equal(select(records, { windows, courts: ['B1', 'A8', 'B3'], courtsNeeded: 1, zoneFirst: true }), null);
});

test('两小时任务不提交已过期的格子或异常时长拼出的场次', () => {
  const one = { ...plan, courtsNeeded: 1, zoneFirst: true };
  const records = [
    court('B7', [row('10:00', '10:30'), row('10:30', '12:00')]),
    court('B6', [row('10:00', '12:00', { overdue: true })]),
    court('B5', [row('10:00', '10:00')]),
  ];
  assert.equal(select(records, one), null);
});

const flexible = {
  windows: [['14:00', '16:00'], ['10:00', '12:00'], ['12:00', '14:00'], ['16:00', '18:00']] as [string, string][],
  courts: ['B7', 'B4', 'B3', 'A7', 'A6'], courtsNeeded: 2, zoneFirst: true, allowSingleFallback: true,
};

function flexibleMatrix(hours: Record<string, number[]>): MatrixCourt[] {
  return flexible.courts.map(name => court(name, (hours[name] ?? []).map(h =>
    row(h + ':00', (h + 1) + ':00', { reserveId: name + '-' + h, price: 12500 }))));
}

test('灵活双场先跨时段查 B+B，再混区，再 A+A，最后才允许一块', () => {
  const records = flexibleMatrix({ B7: [14, 15, 16, 17, 10, 11], B4: [16, 17], A7: [14, 15, 10, 11, 12, 13], A6: [12, 13] });
  const choice = () => {
    const result = select(records, flexible, 50000)!;
    return [result.window[0], ...result.plans.map(p => p.court)];
  };
  assert.deepEqual(choice(), ['16:00', 'B7', 'B4']);
  records[1].rowList[1].inventory = 0;
  assert.deepEqual(choice(), ['14:00', 'B7', 'A7']);
  records[0].rowList = records[0].rowList.filter(r => r.startTime >= '16:00');
  assert.deepEqual(choice(), ['12:00', 'A7', 'A6']);
  records[4].rowList[0].lock = true;
  assert.deepEqual(choice(), ['16:00', 'B7']);
});

test('灵活双场回退一块不跨窗拼场，双块限额不能全给一块，旧双场仍须订满', () => {
  const records = flexibleMatrix({ B7: [14, 15], B4: [10, 11], B3: [14] });
  assert.equal(select(records, { ...flexible, allowSingleFallback: false }), null);
  assert.equal(select(records, { ...flexible, zoneFirst: false }), null);
  const result = select(records, flexible, 50000);
  assert.deepEqual(result?.plans.map(p => p.court), ['B7']);
  assert.equal(result?.hours, 2);
  records[0].rowList[0].price += 1;
  assert.deepEqual(select(records, flexible, 50000)?.plans.map(p => p.court), ['B4']);
  assert.equal(select(records, flexible, 49999), null);
});

test('灵活双场合计未超限时仍过滤单块超限场，按场号顺位补下一块', () => {
  const records = flexibleMatrix({ B7: [14, 15], B4: [14, 15], B3: [14, 15] });
  records[0].rowList[0].price += 1;
  records[1].rowList[0].price -= 1;
  const result = select(records, flexible, 50000);
  assert.deepEqual(result?.plans.map(p => p.court), ['B4', 'B3']);
  assert.equal(result?.totalPrice, 49999);
  assert.equal(result?.hours, 4);
});

test('灵活双场缺页、重复页或重复场次编号时不能假定可用', () => {
  const records = flexibleMatrix({ B7: [14, 15], B4: [14, 15] });
  assert.equal(select(records.slice(0, 2), flexible, 50000), null);
  assert.equal(select([...records, records[0]], flexible, 50000), null);
  records[1].rowList[0].reserveId = records[0].rowList[0].reserveId;
  assert.equal(select(records, flexible, 50000), null);
});

test('灵活双场单个合并格和连续小时格可在同一窗口一起选', () => {
  const records = flexibleMatrix({ B4: [14, 15], A7: [14, 15] });
  records[0].rowList = [row('14:00', '16:00', {price: 25000})];
  assert.deepEqual(select(records, flexible, 50000)?.plans.map(p => p.court), ['B7', 'B4']);
  records[0].rowList[0].price = 25001;
  assert.deepEqual(select(records, flexible, 50000)?.plans.map(p => p.court), ['B4', 'A7']);
});

const explicit: Plan = {
  courtsNeeded: 2, zoneFirst: true, courts: ['B7', 'B4', 'B3', 'B2'],
  windows: [['14:00', '18:00'], ['10:00', '12:00']],
  choices: [
    { window: ['14:00', '18:00'], courts: ['B7'] },
    { window: ['14:00', '18:00'], courts: ['B4'] },
    { window: ['10:00', '12:00'], courts: ['B4', 'B3'] },
    { window: ['10:00', '12:00'], courts: ['B4', 'B2'] },
    { window: ['10:00', '12:00'], courts: ['B3', 'B2'] },
  ],
};

function explicitMatrix() {
  return explicit.courts.map(name => court(name, [10,11,14,15,16,17].map(h =>
    row(h + ':00', (h+1) + ':00', { reserveId: name + '-' + h, price: 12500 }))));
}

test('明确整单只按指定顺位尝试，任意一格缺货都换下一整单', () => {
  const matrix = explicitMatrix();
  const current = () => {
    const result = select(matrix, explicit, 50000);
    return result && [result.window.join('-'), result.plans.map(p => p.court).join('/'), result.hours, result.totalPrice];
  };
  assert.deepEqual(current(), ['14:00-18:00', 'B7', 4, 50000]);
  matrix[0].rowList[4].inventory = 0;
  assert.deepEqual(current(), ['14:00-18:00', 'B4', 4, 50000]);
  matrix[1].rowList[5].lock = true;
  assert.deepEqual(current(), ['10:00-12:00', 'B4/B3', 4, 50000]);
  matrix[2].rowList[0].overdue = true;
  assert.deepEqual(current(), ['10:00-12:00', 'B4/B2', 4, 50000]);
  matrix[2].rowList[0].overdue = false;
  matrix[1].rowList[0].inventory = 0;
  assert.deepEqual(current(), ['10:00-12:00', 'B3/B2', 4, 50000]);
  matrix[2].rowList[0].inventory = 0;
  assert.equal(current(), null);
});

test('明确整单禁止仅按场号、时段重组，空列表、缺页、重复场号不能退回旧模式', () => {
  const records = explicitMatrix();
  const firstOnly = { ...explicit, choices: explicit.choices!.slice(0, 1), allowSingleFallback: true };
  records[0].rowList[2].inventory = 0;
  assert.equal(select(records, firstOnly, 50000), null);
  assert.equal(select(records, { ...explicit, choices: [] }, 50000), null);
  assert.equal(select(records.slice(1), explicit, 50000), null);
  assert.equal(select([...records, records[0]], explicit, 50000), null);
});

test('明确整单中单场四小时使用完整限额，两小时仅限明确授权且使用一半', () => {
  const records = explicitMatrix();
  const plan: Plan = { ...explicit, choices: [explicit.choices![0], { window: ['10:00','12:00'], courts:['B4'] }] };
  records[0].rowList[2].price++;
  assert.deepEqual(select(records, plan, 50000)?.plans.map(p => p.court), ['B4']);
  assert.equal(select(records, plan, 49999), null);
  records[0].rowList = [row('14:00','16:00', {price:25000}), row('16:00','18:00', {price:25000})];
  assert.equal(select(records, plan, 50000)?.hours, 4);
  records[0].rowList[1].reserveId = records[0].rowList[0].reserveId;
  assert.equal(select(records, plan, 50000)?.hours, 2);
});

test('明确整单不接收周末白名单之外的起止时刻和场号', () => {
  const matrix = explicitMatrix();
  matrix[0].rowList = [row('11:00', '13:00', { price: 25000 })];
  const choice = { window:['11:00','13:00'] as [string,string], courts:['B7'] };
  assert.equal(select(matrix, { ...explicit, windows:[choice.window], choices:[choice] }, 50000), null);
  const a1 = court('A1', [row('10:00','12:00')]);
  assert.equal(select([a1], { ...explicit, courts:['A1'], choices:[{ window:['10:00','12:00'], courts:['A1'] }] }, 50000), null);
});
