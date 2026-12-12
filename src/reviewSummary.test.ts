import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ReplayEvent } from './replay.ts';
import { reviewSummary } from './reviewSummary.ts';

const T = Date.parse('2026-12-13T07:00:00+08:00');
const plan: ReplayEvent = {
  at: T - 100000, phase: 'waiting', kind: 'plan', releaseAt: T, mode: 'release', date: '2026-12-19',
  windows: [['14:00','16:00'], ['10:00','12:00']], courts: ['B3','A7'], courtsNeeded: 1, zoneFirst: true,
  confirm: true, fast: true, maxPrice: 25000, cardPay: true, maxCardPayment: 22000, allowFullPrice: true, restored: false,
};
const choice: ReplayEvent = {
  kind: 'choice', court: 'B3', window: ['10:00','12:00'], original: 25000, at: T, phase: 'snipe',
};
const sending: ReplayEvent = {
  kind: 'sending', at: T, phase: 'snipe', sent: T - 3, offsetMs: -44,
  api: 'trade.order.create', amount: 22000, card: true,
};
const reply: ReplayEvent = {
  ...sending, kind: 'request', at: T + 815, received: T + 815, elapsedMs: 818, arrived: T - 36,
  code: 'FAIL_BIZ_PIECE_INVENTORY_NONE',
};
const cell = {
  court: 'B3', start: '10:00', end: '11:00', price: 12500, inventory: 1, open: true, locked: false, own: false,
};
const cells = [cell, { ...cell, start: '11:00', end: '12:00' }];
function matrix(ms: number, snapshot = cells): ReplayEvent {
  return {
    kind: 'request', api: 'reserve.matrix.price', at: T + ms, phase: 'poll', code: 'SUCCESS',
    sent: T + ms - 35, received: T + ms, offsetMs: 0, pageNo: 0, pageSize: 7, cells: snapshot,
  };
}

test('复盘用实际场次和校时后的发回时刻，网关时刻不二次校时，失败也保留逐单证据', () => {
  const out = reviewSummary([plan, choice, sending, reply,
    { kind: 'end', phase: 'finish', at: T + 120000, outcome: '截止前无合格场地' },
  ]);
  assert.match(out, /截止前无合格场地/);
  assert.match(out, /B3 10:00–12:00.*-47.*-36.*\+771.*818.*FAIL_BIZ_PIECE_INVENTORY_NONE/);
  assert.equal(out.split('\n').filter(l => l.startsWith('| B3 10:00–12:00')).length, 1);
  assert.match(out, /无开售.*观测/);
});

test('已有建单但扣款待核对，后续快照不能覆盖结果，缺少到达时刻不能用发出时间代替', () => {
  const out = reviewSummary([plan, choice, { ...reply, arrived: undefined, code: 'SUCCESS' },
    { ...reply, api: 'trade.pay.startCardPay', code: 'NETWORK_ERROR', elapsedMs: 230 },
    { kind: 'end', phase: 'finish', at: T + 1200, outcome: '已建单', payment: '扣款待核对',
      court: 'B3', window: ['10:00','12:00'] },
    { ...matrix(7200), phase: 'sample' },
  ]);
  assert.match(out, /已建单.*B3 10:00–12:00.*扣款待核对/);
  assert.match(out, /-47.*未知.*\+771/);
  assert.match(out, /NETWORK_ERROR/);
  assert.match(out, /前 5 秒.*无.*观测/);
  assert.match(out, /\+7200/);
});

test('库存只认同一响应完整时段，未开售、半场、锁定不等于售罄，重复快照保留观测时间', () => {
  const out = reviewSummary([plan,
    matrix(10, cells.map(c => ({ ...c, open: false }))),
    matrix(20, [cell]),
    matrix(30, [cells[1]]),
    matrix(40), { ...matrix(50), cells: undefined, sameAs: T + 40 },
    matrix(60, [cell, { ...cells[1], locked: true }]),
    matrix(70, [cell, { ...cells[1], inventory: 0 }]),
  ]);
  const row = out.split('\n').find(l => l.startsWith('| B3 10:00–12:00'))!;
  assert.match(row, /\+40.*\+50.*\+70/);
  assert.match(row, /锁.*\+60/);
  assert.doesNotMatch(row, /\+(10|20|30)/);
  assert.doesNotMatch(out, /A7 10:00–12:00.*无货/);
});

test('建单请求只有发出记录时标为待核对，不推断成交或失败', () => {
  const out = reviewSummary([plan, choice, sending]);
  assert.match(out, /B3 10:00–12:00.*-47.*待核对/);
  assert.doesNotMatch(out, /已建单|支付成功/);
});

test('启动复盘不假定已经开抢，按目标时区显示开售时刻和支付授权', () => {
  const out = reviewSummary([plan]);
  assert.match(out, /已启用.*等待结果/);
  assert.match(out, /2026-12-13 07:00:00/);
  assert.match(out, /2026-12-19/);
  assert.match(out, /¥250/);
  assert.match(out, /¥220/);
  assert.doesNotMatch(out, /无货|失败/);
});

test('阶段、校时和接口耗时来自实际观测，收费金额和锁定时刻不按猜测补全', () => {
  const out = reviewSummary([
    plan,
    { kind: 'clock', at: T - 50000, phase: 'calibration', offset: -44, rtt: 13.7, samples: 12 },
    { kind: 'aim', at: T - 12000, phase: 'snipe', sendAt: T - 47, marginMs: -40 },
    { kind: 'candidates', at: T - 72000, phase: 'prearm', options: [
      { court: 'B3', window: ['14:00','16:00'], original: 25000, quote: 22000 },
      { court: 'B3', window: ['10:00','12:00'], original: 25000 },
    ] },
    { kind: 'stage', at: T + 2000, phase: 'poll', code: '转入轮询' },
    { ...matrix(2300), elapsedMs: 276 },
    { ...matrix(2900), elapsedMs: 590 },
    { ...matrix(3100), elapsedMs: 200, cells: undefined, code: 'NETWORK_ERROR' },
    { kind: 'end', at: T + 3200, phase: 'finish', outcome: '已建单', payment: '已付', amount: 22000 },
  ]);
  assert.match(out, /备单 2 组.*B3 14:00–16:00.*B3 10:00–12:00/);
  assert.match(out, /计划发出 -47 ms.*预计到达 -40 ms/);
  assert.match(out, /偏差 -44 ms.*14 ms.*12/);
  assert.match(out, /转入轮询/);
  assert.match(out, /reserve.matrix.price.*3.*276.*590.*NETWORK_ERROR/);
  assert.match(out, /已付.*¥220/);
});

test('同场按窗口分开且同一页后续补采能反映释放', () => {
  const out = reviewSummary([plan,
    matrix(75, [{ ...cell, start: '14:00', end: '16:00', inventory: 0 }]),
    { ...matrix(99), phase: 'sample', cells: [{ ...cell, start: '14:00', end: '16:00' }] },
    matrix(100, [{ ...cell, start: '10:00', end: '12:00', own: true }]),
  ]);
  assert.match(out, /B3 14:00–16:00.*\+99.*\+75.*恢复可订/);
  assert.match(out, /B3 10:00–12:00.*本人订单.*\+100/);
});

test('明确区分卡价建单和原价待付，避免将报价当成实付', () => {
  const out = reviewSummary([plan, choice, reply, choice, {
    ...reply, sent: T + 850, received: T + 1400, arrived: undefined, amount: 25000, card: false, code: 'SUCCESS', orderStatus: 'UNPAID',
  }]);
  assert.match(out, /卡价 ¥220.*FAIL_BIZ/);
  assert.match(out, /原价 ¥250.*UNPAID/);
});

test('首发回包以后才观察到库存，报告保留首发决策的观测缺口', () => {
  const out = reviewSummary([plan, choice, sending, reply, matrix(1130)]);
  assert.match(out, /首个.*\+1130/);
  assert.match(out, /首次建单返回前.*无.*观测/);
});

test('同场早发晚回的旧查询不能推断库存重新释放', () => {
  const out = reviewSummary([plan, matrix(100, cells.map(c => ({ ...c, inventory: 0 }))),
    { ...matrix(200), sent: T + 20 }]);
  assert.doesNotMatch(out, /恢复可订/);
});

test('库存值异常或同页引用丢失，不把缺失数据计为可订或库存零', () => {
  const out = reviewSummary([plan, matrix(60, [cell, { ...cells[1], inventory: 2 }]), {
    ...matrix(90), cells: undefined, sameAs: T + 20,
  }]);
  assert.match(out, /无开售.*观测/);
  assert.doesNotMatch(out, /\| B3 10:00–12:00/);
});

test('建单按实际执行阶段标注，标准码以外的内容不透传', () => {
  const out = reviewSummary([plan, choice, reply, { ...reply, phase:'poll', code: 'ERROR::token=private' },
    { kind:'stage', phase:'finish', at:T, code:'错误详情包含 13800000000' },
    { kind:'end', phase:'finish', at:T, outcome:'停止', payment:'private-order' },
  ]);
  assert.match(out, /准点.*FAIL_BIZ/);
  assert.match(out, /轮询.*未知/);
  assert.doesNotMatch(out, /private|token|13800000000/);
});

test('非标准场号和时段不会透传到复盘，正常多场名称保留', () => {
  const out = reviewSummary([plan,
    { ...choice, court:'private-key' }, reply,
    { kind:'end', phase:'finish', at:T, outcome:'已建单', court:'B3/A7', window:['10:00','12:00'] },
  ]);
  assert.match(out, /B3\/A7 10:00–12:00/);
  assert.doesNotMatch(out, /private-key/);
});

test('只用首笔真实网关证据计算目标误差，之后的到达时间不能冒充首发', () => {
  const aim: ReplayEvent = { kind:'aim', at: T-15000, phase:'snipe', sendAt:T-47, marginMs:-40 };
  const out = reviewSummary([plan, aim, choice, sending, reply]);
  assert.match(out, /首发实际到达 -36 ms，比计划晚 4 ms/);
  const missing = reviewSummary([plan, aim, choice, sending, { ...reply, arrived:undefined },
    { ...reply, sent:T+500, arrived:T+510, received:T+800 }]);
  assert.doesNotMatch(missing, /首发实际到达/);
});
