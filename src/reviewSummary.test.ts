import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ReplayEvent } from './replay.ts';
import { reviewSummary } from './reviewSummary.ts';

type RequestEvent = Extract<ReplayEvent, { kind: 'request' | 'sending' }>;

const T = Date.parse('2026-12-13T07:00:00+08:00');
const plan: ReplayEvent = {
  at: T - 100000, phase: 'waiting', kind: 'plan', releaseAt: T, mode: 'release', date: '2026-12-19',
  windows: [['14:00','16:00'], ['10:00','12:00']], courts: ['B3','A7'], courtsNeeded: 1, zoneFirst: true,
  confirm: true, fast: true, maxPrice: 25000, cardPay: true, maxCardPayment: 22000, allowFullPrice: true, restored: false,
};
const choice: ReplayEvent = {
  kind: 'choice', court: 'B3', window: ['10:00','12:00'], original: 25000, at: T, phase: 'snipe',
};
const sending: RequestEvent = {
  kind: 'sending', at: T, phase: 'snipe', sent: T - 3, offsetMs: -44,
  api: 'trade.order.create', amount: 22000, card: true,
};
const reply: RequestEvent = {
  ...sending, kind: 'request', at: T + 815, received: T + 815, elapsedMs: 818, arrived: T - 36,
  code: 'FAIL_BIZ_PIECE_INVENTORY_NONE',
};
const cell = {
  court: 'B3', start: '10:00', end: '11:00', price: 12500, inventory: 1, open: true, locked: false, own: false,
};
const cells = [cell, { ...cell, start: '11:00', end: '12:00' }];
function matrix(ms: number, snapshot = cells): RequestEvent {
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
  assert.doesNotMatch(out, /库存预取/);
});

test('开售前复核记录校时后的发回时刻，单独统计，不算作首发后的预取', () => {
  const out = reviewSummary([plan, { ...matrix(-9600), phase:'recheck', offsetMs:-12, code:'TIMEOUT', cells:undefined },
    { kind:'stage', phase:'recheck', at:T-9600, code:'库存复核失败，保留原备单' }, choice, reply, matrix(1100)]);
  assert.match(out, /开售前复核.*-9647 ms.*-9612 ms.*TIMEOUT/);
  assert.match(out, /库存复核失败，保留原备单/);
  assert.match(out, /reserve.matrix.price（开售前复核）.*1.*TIMEOUT/);
  assert.match(out, /reserve.matrix.price（轮询）.*1/);
  assert.doesNotMatch(out, /## 库存预取/);
});

test('库存预取逐轮列出实测时间、失败码和采用情况，与普通轮询分开统计', () => {
  const out = reviewSummary([plan, choice, sending,
    { ...matrix(400), phase:'prefetch', sent:T+100, offsetMs:-44, elapsedMs:299.8 },
    { ...matrix(700), phase:'prefetch', sent:T+500, offsetMs:-44, elapsedMs:200, cells:undefined, code:'TIMEOUT' },
    { ...matrix(720), phase:'prefetch', cells:undefined, code:'ERROR::private-token' },
    { ...sending, phase:'prefetch', api:'reserve.matrix.price', sent:T+730 },
    { ...matrix(790), phase:'prefetch', received:undefined, elapsedMs:999 },
    reply, { kind:'stage', at:T+820, phase:'prefetch', code:'预取失败，回退到轮询' },
    { ...matrix(1130), elapsedMs:35 },
  ]);
  const table = out.split('## 库存预取')[1]?.split('## ')[0] ?? '';
  assert.match(table, /1 .*\+56.*\+356.*300.*SUCCESS/);
  assert.match(table, /2 .*\+456.*\+656.*200.*TIMEOUT/);
  assert.match(table, /3 .*\+685.*\+720.*未知.*未知/);
  assert.doesNotMatch(table, /\+730|\+1130/);
  assert.doesNotMatch(out, /999/);
  assert.match(out, /预取失败，回退到轮询/);
  assert.match(out, /首个.*\+356/);
  assert.doesNotMatch(out, /首次建单返回前.*无.*观测|private-token/);
  assert.match(out, /reserve.matrix.price.*库存预取.*3.*250.*300/);
  assert.match(out, /reserve.matrix.price.*轮询.*1.*35.*35/);
});

test('连续换场重复采用不同预取结果时，复盘保留实际采用次数', () => {
  const out = reviewSummary([plan,
    { ...matrix(400), phase:'prefetch' }, { kind:'stage', at:T+550, phase:'poll', code:'采用预取库存' },
    { ...matrix(1450), phase:'prefetch' }, { kind:'stage', at:T+1650, phase:'poll', code:'采用预取库存' },
  ]);
  assert.match(out, /采用预取库存 2 次/);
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
  assert.match(out, /首发时序.*-47.*-47.*-36.*\+771/);
  const missing = reviewSummary([plan, aim, choice, sending, { ...reply, arrived:undefined },
    { ...reply, sent:T+500, arrived:T+510, received:T+800 }]);
  assert.doesNotMatch(missing, /首发实际到达/);
  const interrupted = reviewSummary([plan, aim, choice, sending, { ...reply, sent:T+500, arrived:T+510, received:T+800 }]);
  assert.match(interrupted, /首发时序.*-47.*-47.*未知.*未知/);
  assert.doesNotMatch(interrupted, /首发实际到达/);
});

test('双场任务复盘区分双场与单场上限、预订目标及实际成交块数', () => {
  const flex: ReplayEvent = { ...plan, courtsNeeded:2, allowSingleFallback:true, maxPrice:50000, maxCardPayment:44000 };
  const waiting = reviewSummary([flex]);
  assert.match(waiting, /2 块优先.*1 块兜底/);
  assert.match(waiting, /双场.*¥500.*¥440/);
  assert.match(waiting, /单场.*¥250.*¥220/);
  const done: ReplayEvent = { kind:'end', phase:'finish', at:T+2000, outcome:'已建单', payment:'已支付',
    court:'B3', window:['10:00','12:00'], amount:22000 };
  assert.match(reviewSummary([flex, done]), /已建单.*1 块.*B3 10:00–12:00.*¥220/);
  assert.match(reviewSummary([flex, { ...done, court:'B3/A7', amount:44000 }]),
    /已建单.*2 块.*B3\/A7 10:00–12:00.*¥440/);
  assert.doesNotMatch(reviewSummary([{ ...flex, allowSingleFallback:undefined }]), /兜底|单场|¥220|¥250/);
});

test('指定组合摘要按真实顺序和总场时展示授权，仅统计同一响应内完整的组合', () => {
  const fixed: ReplayEvent = { ...plan, courtsNeeded:2, maxPrice:50000, maxCardPayment:44000,
    courts:['B7','B4','B3','B2'],windows:[['14:00','18:00'],['10:00','12:00']], choices:[
      {window:['14:00','18:00'],courts:['B7']}, {window:['14:00','18:00'],courts:['B4']},
      {window:['10:00','12:00'],courts:['B4','B3']}, {window:['10:00','12:00'],courts:['B4','B2']},
      {window:['10:00','12:00'],courts:['B3','B2']},
    ] };
  const headline = reviewSummary([fixed]);
  assert.match(headline, /B7 14:00–18:00.*B4 14:00–18:00.*B4\/B3 10:00–12:00.*B4\/B2 10:00–12:00.*B3\/B2 10:00–12:00/s);
  assert.match(headline, /4 小时.*¥500.*¥440/);
  assert.doesNotMatch(headline, /区域优先|2 块优先|兜底|¥250|¥220/);
  const withSingle = reviewSummary([{...fixed, choices:[...fixed.choices!,{window:['10:00','12:00'],courts:['B3']}]}]);
  assert.match(withSingle, /2 小时.*¥250.*¥220/);
  const four = [14,15,16,17].map(h=>({...cell,court:'B7',start:h+':00',end:(h+1)+':00'}));
  const b4 = cells.map(c=>({...c,court:'B4'}));
  const md = reviewSummary([fixed, matrix(50, [...four.slice(0,3),...b4]), matrix(100, cells),
    matrix(200, [...four,...b4,...cells,...cells.map(c=>({...c,court:'B7'}))]),
    matrix(300, [...b4,cell,{...cells[1],inventory:0}]),
    {kind:'end',phase:'finish',at:T+500,outcome:'已建单',court:'B7',window:['14:00','18:00'],payment:'已支付',amount:44000},
  ]);
  assert.match(md,/已建单.*1 块.*B7 14:00–18:00.*已支付.*¥440/);
  const inventory = md.split('## 库存观测')[1];
  assert.match(inventory,/B7 14:00–18:00.*\+200/);
  assert.match(inventory,/B4\/B3 10:00–12:00.*\+200.*\+300/);
  assert.doesNotMatch(inventory, /\+50|\+100|\| B[734] 10:00–12:00|B4 14:00–18:00|B4\/B2/);
});

test('指定组合的长优先级列表将后续单场兜底折叠，顺序仍可还原', () => {
  const out = reviewSummary([{ ...plan, maxPrice:50000, maxCardPayment:44000,
    choices:[
      {window:['14:00','18:00'],courts:['B7']}, {window:['14:00','18:00'],courts:['B4']},
      {window:['10:00','12:00'],courts:['B4','B3']}, {window:['10:00','12:00'],courts:['B4','B2']},
      {window:['10:00','12:00'],courts:['B3','B2']}, {window:['12:00','14:00'],courts:['B4']},
      {window:['12:00','14:00'],courts:['B3']},
    ] }]);
  assert.match(out,/5\. B3\/B2 10:00–12:00.*<details>.*单场兜底.*6\. B4 12:00–14:00.*7\. B3 12:00–14:00.*<\/details>/s);
});
