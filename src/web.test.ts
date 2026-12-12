import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const read = (file: string) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');

/** 跑实际页面脚本，隔离浏览器 DOM、定时器与 HTTP 请求。 */
function page(mode = 'schedule', cardResult?: { paid: boolean; unknown?: boolean }) {
  const elements = new Map();
  const el = (id: string) => {
    if (!elements.has(id)) elements.set(id, {
      checked: false, disabled: false, value: '', dataset: {},
      classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, querySelectorAll: () => [],
      addEventListener(name: string, fn: () => void) { this['on' + name] = fn; },
    });
    return elements.get(id);
  };
  for (const [, id, attrs] of read('index.html').matchAll(/\bid="([^"]+)"([^>]*)>/g)) {
    el(id).value = attrs.match(/value="([^"]*)"/)?.[1] || '';
    el(id).checked = /\bchecked\b/.test(attrs);
  }
  const requests: any[] = [];
  const questions: string[] = [];
  const ctx = vm.createContext({
    document: { getElementById: el, addEventListener() {}, querySelectorAll: () => [] },
    setInterval() {}, setTimeout() {}, clearTimeout() {}, clearInterval() {},
    confirm(q: string) { questions.push(q); return true; },
    async fetch(path: string, options: { body?: string }) {
      if (path === '/api/state') return new Promise(() => {});
      const body = JSON.parse(options.body!);
      requests.push(body);
      return { ok: true, json: async () => ({
        task: body, order: { orderId: 'demo', price: 25000, status: 'UNPAID', subOrders: [] },
        cardPay: cardResult, paymentNote: cardResult?.paid ? '已用储值卡支付' : '待核对',
      }) };
    },
  });
  const run = (js: string) => vm.runInContext(js, ctx);
  run(read('tasks.js'));
  run(read('app.js'));
  el('task-date').value = '2099-01-03';
  el('mobile').value = '13800000000';
  run(`loadTasks = loadOrders = async () => {};
    state.config = { cardPay: true, maxPrice: 50000 };
    state.date = '2099-01-03';
    state.selectedCourts = ['B7', 'A6'];
    setBookMode('${mode}')`);
  const check = (id: string, value = true) => {
    el(id).checked = value;
    el(id).onchange?.();
  };
  return { run, el, check, questions, requests };
}

test('网页定时单选四窗口只要一块场，退出后仍按原窗口和块数提交', async () => {
  const { el, check, requests } = page();
  check('weekend-plan');
  await el('task-add').onclick();
  assert.deepEqual(requests[0].windows, [['14:00', '16:00'], ['10:00', '12:00'], ['12:00', '14:00'], ['16:00', '18:00']]);
  assert.deepEqual(requests[0].courts, ['B7', 'B6', 'B5', 'B4', 'B3', 'B2', 'A7', 'A6', 'A5', 'A4', 'A3', 'A2']);
  assert.equal(requests[0].zoneFirst, true);
  assert.equal(requests[0].courtsNeeded, 1);
  assert.equal(requests[0].window, undefined);
  check('weekend-plan', false);
  await el('task-add').onclick();
  assert.deepEqual(requests[1].window, ['10:00', '12:00']);
  assert.deepEqual(requests[1].courts, ['B7', 'A6']);
  assert.equal(requests[1].courtsNeeded, 2);
  assert.equal(requests[1].windows, undefined);
});

test('网页周末捡漏由后端逐窗口算截止，手动输入才发 until', async () => {
  const { el, check, requests } = page('watch');
  check('weekend-plan');
  await el('watch-add').onclick();
  assert.equal(requests[0].until, undefined);
  assert.equal(requests[0].windows.length, 4);
  el('watch-until').value = '2099-01-02T09:50';
  el('watch-until').oninput();
  await el('watch-add').onclick();
  assert.equal(requests[1].until, '2099-01-02T09:50');
});

test('网页试算任务不扣款，真实任务需明确确认，切换模式不继承扣款授权', async () => {
  const { run, el, check, requests, questions } = page();
  await el('task-add').onclick();
  assert.equal(requests[0].cardPay, false);
  assert.equal(questions.length, 0);
  check('task-confirm');
  check('card-pay');
  await el('task-add').onclick();
  assert.equal(requests[1].cardPay, true);
  assert.equal(requests[1].maxCardPayment, 220);
  assert.equal(requests[1].allowFullPrice, false);
  assert.match(questions[0], /220/);
  run("setBookMode('watch')");
  check('watch-confirm');
  await el('watch-add').onclick();
  assert.equal(requests[2].cardPay, false);
  assert.equal(requests[2].allowFullPrice, true);
});

test('网页拒绝超过配置原价上限、无效扣卡上限，同一任务提交中不重复发送', async () => {
  const { el, check, requests } = page();
  el('task-max').value = '501';
  await el('task-add').onclick();
  assert.equal(requests.length, 0);
  el('task-max').value = '250';
  check('task-confirm');
  check('card-pay');
  el('card-max').value = '';
  await el('task-add').onclick();
  assert.equal(requests.length, 0);
  el('card-max').value = '215.50';
  check('allow-full-price');
  await Promise.all([el('task-add').onclick(), el('task-add').onclick()]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].maxCardPayment, 215.5);
  assert.equal(requests[0].allowFullPrice, true);
});

test('网页立即下单显示支付结果，已扣款或支付未知都不能显示待付款', async () => {
  for (const paid of [true, false]) {
    const { el, check, requests, questions } = page('now', { paid, unknown: !paid });
    check('card-pay');
    await el('book').onclick();
    assert.equal(requests[0].cardPay, true);
    assert.match(questions[0], /220/);
    assert.doesNotMatch(el('result').innerHTML, /待支付|前到小程序支付/);
    assert.match(el('result').innerHTML, paid ? /已支付/ : /支付结果未知/);
  }
});

test('未支付订单中的金额字段不当作实付，建单后状态无法确认时不提示再次付款', async () => {
  const { run, el } = page('now');
  assert.equal(run("orderDetail({status:'UNPAID',payment:22000}).length"), 0);
  assert.match(run("orderDetail({status:'PAID',payment:22000})[0]"), /实付.*220/);
  run(`fetch = async () => ({ok:true, json:async () => ({
    order:{orderId:'demo',status:'UNPAID',price:25000},paymentUnknown:true
  })})`);
  await el('book').onclick();
  assert.match(el('result').innerHTML, /支付结果未知/);
  assert.doesNotMatch(el('result').innerHTML, /前到小程序支付/);
});

test('重复点捡漏标签不重置已手动确认的截止时间', async () => {
  const { run, el, requests } = page('watch');
  el('watch-until').value = '2099-01-02T09:50';
  el('watch-until').oninput();
  run("setBookMode('watch')");
  await el('watch-add').onclick();
  assert.equal(requests[0].until, '2099-01-02T09:50');
});

test('任务卡优先展示实际成交场地时段，支付未知时不可批量清理', () => {
  const { run } = page();
  run(`const booked = {id:'t', date:'2099-01-03', status:'success', orderId:'demo', finishedAt:Date.now(),
    plan:{windows:[['14:00','16:00'],['10:00','12:00']],courts:['B3','B7'],courtsNeeded:1},
    bookedWindow:['10:00','12:00'], bookedCourt:'B7', paymentUnknown:true, logs:[]}`);
  assert.match(run('cardHTML(booked)'), /B7 场 · 10:00–12:00/);
  assert.doesNotMatch(run('cardHTML(booked)'), /14:00–16:00/);
  assert.match(run('cardHTML(booked)'), /支付结果未知/);
  assert.equal(run('canClear(booked)'), false);
  run("state.orderLive.set('demo', {order:{status:'PAID'}})");
  assert.doesNotMatch(run('cardHTML(booked)'), /支付结果未知/);
  assert.match(run('cardHTML(booked)'), /B7 场 · 10:00–12:00/);
});

test('任务卡无到达时间时不能将发送时间当作到达，已结束订单不触发加速刷新', () => {
  const { run } = page();
  run(`state.tasks = [{status:'success',creatingAt:1,logs:[{text:'狙击：#1 B3 发 T-35ms 回 T+517ms SUCCESS'}]}]`);
  assert.equal(run('shotsOf(state.tasks[0])[0].at'), undefined);
  assert.equal(run('taskPollDelay()'), 5000);
});

test('周末截止随结束时间重算，手填后改时间不覆盖，清空恢复自动', () => {
  const { el } = page('watch');
  el('to').value = '11:00';
  el('to').onchange();
  assert.equal(el('watch-until').value, '2099-01-02T10:00');
  el('watch-until').value = '2099-01-02T09:50';
  el('watch-until').oninput();
  el('to').value = '12:00';
  el('to').onchange();
  assert.equal(el('watch-until').value, '2099-01-02T09:50');
  el('watch-until').value = '';
  el('watch-until').oninput();
  el('watch-until').onchange?.();
  assert.equal(el('watch-until').value, '2099-01-02T11:00');
});
