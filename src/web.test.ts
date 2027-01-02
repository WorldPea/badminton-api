import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { addDays, epochOf, releaseEpoch } from './shared/time.ts';

const read = (file: string) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');

/** 跑实际页面脚本，隔离浏览器 DOM、定时器与 HTTP 请求。 */
function page(mode = 'schedule', cardResult?: { paid: boolean; unknown?: boolean }, timers?: Pick<typeof globalThis, 'setInterval' | 'setTimeout'>) {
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
  const paths: string[] = [];
  const questions: string[] = [];
  const ctx = vm.createContext({
    document: { getElementById: el, addEventListener() {}, querySelectorAll: () => [] },
    setInterval() {}, setTimeout() {}, clearTimeout() {}, clearInterval() {},
    ...timers,
    confirm(q: string) { questions.push(q); return true; },
    async fetch(path: string, options: { body?: string }) {
      paths.push(path);
      if (path === '/api/state') return new Promise(() => {});
      if (path === '/api/tasks') return { ok: true, json: async () => ({ now: Date.now(), tzOffset: '+08:00', tasks: [] }) };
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
  run(`const fetchTasks = loadTasks;
    loadTasks = loadOrders = async () => {};
    state.config = { cardPay: true, maxPrice: 50000 };
    state.date = '2099-01-03';
    state.selectedCourts = ['B7', 'A6'];
    setBookMode('${mode}')`);
  const check = (id: string, value = true) => {
    el(id).checked = value;
    el(id).onchange?.();
  };
  return { run, el, check, questions, requests, paths };
}

test('首页跨日空闲时只轮询本地任务，打开和手动刷新仍能查场', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: Date.parse('2030-01-01T16:00:00Z') });
  const { run, el, paths } = page('schedule', undefined, { setInterval, setTimeout });
  assert.deepEqual(paths, ['/api/state']);
  run(`state.header = { today: '2030-01-01', stadium: {} };
    Date.now = () => ${Date.now()};
    loadTasks = fetchTasks; renderTasks = () => {};`);
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(paths.slice(1), ['/api/tasks']);
  assert.equal(run('state.header.today'), '2030-01-02');
  assert.equal(el('today-badge').textContent, '今天 2030-01-02');
  el('refresh').onclick();
  assert.equal(paths.at(-1), '/api/state');
});

test('首页按服务端的观察时长阈值提示登录风险，达到阈值不代表已失效', () => {
  const { run, el } = page();
  const badge = el('token-badge');
  const render = (ageMinutes: number | null, estimateMinutes: number) => {
    run(`state.header = { stadium: {}, credentials: ${JSON.stringify({ ageMinutes, estimateMinutes })} }; renderHeader()`);
  };
  render(8639, 8640);
  assert.equal(badge.className, 'badge ok');
  render(8640, 8640);
  assert.equal(badge.className, 'badge warn');
  assert.match(badge.textContent, /可能|风险/);
  assert.doesNotMatch(badge.textContent, /已失效|已过期/);
  render(8640, 8641);
  assert.equal(badge.className, 'badge ok');
  render(null, 8640);
  assert.equal(badge.className, 'badge');
});

test('定时目标日期跨年、跨月、跨闰日不受设备时区影响', t => {
  const original = process.env.TZ;
  t.after(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });
  for (const zone of ['UTC', 'Asia/Shanghai']) {
    process.env.TZ = zone;
    const { run } = page();
    for (const [date, days] of [['2026-12-31', 1], ['2027-01-02', -2], ['2028-02-28', 1], ['2028-03-01', -1]] as const) {
      assert.equal(run(`addDaysStr('${date}', ${days})`), addDays(date, days), zone);
    }
  }
});

test('定时加载配置、预览、提交和保存默认值均保留场馆开售时刻的秒数', async () => {
  for (const [time, tzOffset] of [['07:00:35', '+08:00'], ['00:05:30', '-03:30'], ['23:55:59', '+05:45']]) {
    const { run, el, requests } = page();
    const today = '2026-12-31';
    const release = epochOf(today, time, tzOffset);
    const header = { today, days: [{ date: today }], stadium: {}, config: {
      maxPrice: 50000, release: { daysBefore: 2, time, tzOffset },
      plan: { courts: ['B7'], windows: [['10:00', '12:00']], courtsNeeded: 1 },
    } };
    el('task-date').value = '';
    await run(`Date.now = () => ${release - 1};
      renderDates = loadMatrix = () => {};
      const originalApi = api;
      api = (path, options) => path === '/api/state' ? ${JSON.stringify(header)} : originalApi(path, options);
      refreshAll()`);
    assert.equal(el('task-at').value, time);
    assert.equal(el('task-date').value, '2027-01-02');
    assert.match(el('task-release-preview').textContent, new RegExp('将在 12-31 周四 ' + time));
    await el('task-add').onclick();
    const { date, daysBefore, at } = requests[0];
    assert.equal(at, time);
    assert.equal(releaseEpoch(date, daysBefore, at, tzOffset), release);
    assert.equal(run(`stepsOf({releaseAt:${release}}).at(-1).rel`), time);
    assert.equal(run(`dayClock(${release})`), '今天 ' + time);

    run(`Date.now = () => ${release}; updateTaskReleasePreview()`);
    assert.match(el('task-release-preview').textContent, /已开售/);
    el('task-at').onchange();
    assert.equal(el('task-date').value, '2027-01-03');
    assert.match(el('task-release-preview').textContent, new RegExp('将在 01-01 周五 ' + time));
    el('task-date').value = '2027-01-09';
    el('task-date').onchange();
    el('task-at').oninput();
    assert.equal(el('task-date').value, '2027-01-09', '开售日期还在未来，保留手选日期');
    await el('save-defaults').onclick();
    assert.equal(requests[1].time, time);
  }
  assert.match(read('index.html'), /id="task-at"[^>]*step="1"/);
});

test('捡漏截止、手动截止校验和订单时间按场馆时区显示', async () => {
  const { run, el, requests } = page('watch');
  const now = epochOf('2026-12-31', '09:40', '-03:30');
  run(`state.config.release = {tzOffset:'-03:30'}; Date.now = () => ${now}`);
  el('task-date').value = '2027-01-01';
  el('task-date').oninput();
  assert.equal(el('watch-until').value, '2026-12-31T09:50');
  assert.equal(run(`shortTime(${now})`), '12-31 09:40');
  assert.equal(run('shortTime(NaN)'), '—', '旧订单时间异常时仍可展示其他记录');
  el('watch-until').oninput();
  assert.match(el('watch-preview').textContent, /捡漏至 12-31 周四 09:50/);
  await el('watch-add').onclick();
  assert.equal(requests[0].until, '2026-12-31T09:50');
});

test('网页定时单选四窗口只要一块场，退出后仍按原窗口和块数提交', async () => {
  const { el, check, requests } = page();
  check('weekend-plan');
  await el('task-add').onclick();
  assert.equal(requests[0].at, '07:00:00');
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

test('任务卡展示双场优先、单场兜底的准点任务和两套限额，普通双场仍为轮询', () => {
  const { run } = page();
  run(`const flex = { id:'flex', date:'2099-01-03', status:'waiting', mode:'release', confirm:true, fast:true,
    createdAt:Date.now(), releaseAt:Date.now()+600000, cardPay:true, allowFullPrice:true,
    maxPrice:50000, maxCardPayment:44000, logs:[],
    plan:{windows:[['14:00','16:00'],['10:00','12:00']],courts:['B7','B4'],courtsNeeded:2,
      zoneFirst:true,allowSingleFallback:true} }`);
  const html = run('cardHTML(flex)');
  assert.match(html, /2 块优先.*1 块兜底/);
  assert.match(html, /准点狙击/);
  assert.match(html, /双场.*¥500.*¥440/);
  assert.match(html, /单场.*¥250.*¥220/);
  const fixed = run('cardHTML({...flex, plan:{...flex.plan, allowSingleFallback:false}})');
  assert.match(fixed, /极速轮询/);
  assert.doesNotMatch(fixed, /1 块兜底|¥250|¥220/);
});

test('任务卡按实际订单场地数显示双场成交或单场兜底，未知时不推测', () => {
  const { run } = page();
  run(`const finished = {id:'flex',date:'2099-01-03',status:'success',orderId:'demo',finishedAt:Date.now(),logs:[],
    plan:{windows:[['14:00','16:00'],['10:00','12:00']],courts:['B7','B4'],courtsNeeded:2,
      zoneFirst:true, allowSingleFallback:true}, bookedWindow:['10:00','12:00']}`);
  const single = run("cardHTML({...finished,bookedCourt:'B4'})");
  assert.match(single, /已订 1 块/);
  assert.match(single, /B4 场 · 10:00–12:00/);
  assert.doesNotMatch(single, /14:00–16:00|2 块/);
  const double = run("cardHTML({...finished,bookedCourt:'B7/B4'})");
  assert.match(double, /已订 2 块/);
  assert.match(double, /B7\/B4 场 · 10:00–12:00/);
  assert.doesNotMatch(run('cardHTML({...finished, status:"failed", orderId:undefined, message:"建单结果未知"})'), /已订 [12] 块/);
});

test('定时与捡漏的双场勾选仅在周末计划下生效，确认框区分两档总额', async () => {
  for (const mode of ['schedule','watch']) {
    const { el, check, requests, questions } = page(mode);
    const id = mode === 'watch' ? 'watch' : 'task';
    check('weekend-plan');
    check('weekend-pair');
    check(id + '-confirm');
    check('card-pay');
    check('allow-full-price');
    el('card-max').value = '440';
    await el(id + '-add').onclick();
    assert.equal(requests[0].allowSingleFallback, true);
    assert.equal(requests[0].zoneFirst, true);
    assert.equal(requests[0].courtsNeeded, 2);
    assert.equal(requests[0].maxPrice, 500);
    assert.equal(requests[0].maxCardPayment, 440);
    assert.equal(requests[0].allowFullPrice, true);
    assert.match(questions[0], /同一时段.*2 块.*1 块/);
    assert.match(questions[0], /双场.*¥500.*¥440/);
    assert.match(questions[0], /单场.*¥250.*¥220/);
    assert.doesNotMatch(questions[0], /订到一块即停/);
    check('weekend-plan', false);
    check('weekend-plan');
    await el(id + '-add').onclick();
    assert.equal(requests[1].courtsNeeded, 1);
    assert.notEqual(requests[1].allowSingleFallback, true);
  }
});

test('非周末日期（如元旦周五）也可在网页提交白天优先双场定时任务', async () => {
  const { el, check, requests } = page('schedule');
  el('task-date').value = '2099-01-02';
  check('weekend-plan');
  check('weekend-pair');
  check('task-confirm');
  check('card-pay');
  el('card-max').value = '440';
  await el('task-add').onclick();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].date, '2099-01-02');
  assert.equal(requests[0].zoneFirst, true);
  assert.equal(requests[0].courtsNeeded, 2);
  assert.equal(requests[0].allowSingleFallback, true);
});

test('勾选双场不会自动提高扣卡金额，退出双场后需重新授权', async () => {
  const { el, check, questions, requests } = page();
  check('weekend-plan');
  check('task-confirm');
  check('card-pay');
  el('card-max').value = '213.51';
  check('weekend-pair');
  await el('task-add').onclick();
  assert.equal(requests[0].maxCardPayment, 213.51);
  assert.match(questions[0], /单场.*¥106.75/);
  check('task-confirm');
  check('card-pay');
  check('weekend-pair', false);
  await el('task-add').onclick();
  assert.equal(requests[1].cardPay, false);
  assert.equal(requests[1].courtsNeeded, 1);
});

function matrixPage() {
  const { run, el } = page('now');
  const table = el('matrix');
  el('court-groups').insertAdjacentHTML = () => {};
  table.children = [];
  Object.defineProperty(table, 'innerHTML', { set: () => { table.children = []; } });
  table.appendChild = (node: any) => table.children.push(node);
  Object.defineProperty(table, 'rows', { get: () => table.children });
  run(`document.createElement = () => ({
    dataset:{}, children:[], get cells(){return this.children},
    appendChild(child){child.cellIndex = this.children.length; this.children.push(child)},
    classList:{toggle(key, active){this[key] = active}},
    setAttribute(key, value){this[key]=value}
  });`);
  return { run, el, table };
}

test('未开售矩阵区分库存与锁定，未知不当无货，折叠后只统计可见场地', () => {
  const { run, el, table } = matrixPage();
  run(`const off = (h, inventory, locked=false) => ({onSale:false, bookable:false, startTime:h+':00', endTime:(h+1)+':00', label:'未开售', inventory, locked});
  renderMatrix({date:'2099-01-03', columns:['14:00','15:00','16:00','17:00','18:00'], rows:[
    {court:'B7',cells:[off(14,1),off(15,0),off(16,1,true),off(17),null]},
    {court:'A1',cells:[off(14,1),null,null,null,null]},
  ],summary:{onSale:false,bookable:0,cells:5}})`);
  assert.deepEqual(Array.from(table.children[0].children, (cell:any) => cell.textContent), ['时间', 'B7', '有库存']);
  const [stock,empty,locked,unknown,gap] = table.children.slice(1).map((row:any) => row.children[1]);
  assert.notEqual(stock.textContent, empty.textContent);
  assert.match(stock.title, /B7 14:00-15:00.*未开售.*有库存/);
  assert.match(empty.title, /未开售.*无库存/);
  assert.match(locked.title, /有库存.*已锁定/);
  assert.match(unknown.title, /库存未知/);
  assert.equal(gap.textContent, '·');
  assert.deepEqual(table.children.slice(1).map((row:any) => row.children.at(-1).textContent), ['1','0','0','？','—']);
  for (const cell of [stock,empty,locked,unknown]) {
    assert.ok(cell.textContent);
    assert.equal(cell.onclick, undefined);
    assert.equal(cell['aria-label'], cell.title);
  }
  assert.match(el('matrix-hint').textContent, /未开售.*有库存 2 格/);
  el('matrix-fold').onclick();
  assert.match(el('matrix-hint').textContent, /有库存 3 格/);
  assert.deepEqual(Array.from(table.children[0].children, (cell:any) => cell.textContent), ['时间', 'B7', 'A1', '有库存']);
  assert.equal(table.children[1].children[2].textContent, '有');
  assert.equal(table.children[1].children.at(-1).textContent, '2');

  run(`renderMatrix({date:'2099-01-03',columns:['14:00','15:00'],rows:[
    {court:'B7',cells:[{...off(14,1),onSale:true,bookable:true,price:12500,label:'¥125'},
      {...off(15,0),onSale:true,label:'已订'}]}],summary:{onSale:true,bookable:1,cells:2}})`);
  const [available,taken] = table.children.slice(1).map((row:any) => row.children[1]);
  assert.equal(available.textContent, '¥125');
  assert.equal(typeof available.onclick, 'function');
  assert.equal(taken.textContent, '已订');
  assert.equal(table.children[0].children.at(-1).textContent, '可订');
  assert.equal(table.children[1].children.at(-1).textContent, '1');
  assert.equal(table.children[2].children.at(-1).textContent, '0');
  assert.match(el('matrix-hint').textContent, /1\/2 格可订/);
});

test('快速切换日期时旧库存晚到不能覆盖新日期的矩阵', async () => {
  const {run} = page();
  const result = await run(`(async () => {
    const rendered = [];
    let finish;
    api = () => new Promise(resolve => { finish = resolve; });
    renderMatrix = data => rendered.push(data.date);
    state.date = '2099-01-03';
    const stale = loadMatrix();
    const oldResponse = finish;
    state.date = '2099-01-04';
    const fresh = loadMatrix();
    finish({date:'2099-01-04'});
    await fresh;
    oldResponse({date:'2099-01-03'});
    await stale;
    return rendered.join(',');
  })()`);
  assert.equal(result, '2099-01-04');
});

test('场地横排、时间纵排，合并时段的价格和点击回填对应列中的实际场地', () => {
  const { run, el, table } = matrixPage();
  el('from').options = [{value:'20:00'}];
  el('to').options = [{value:'22:00'}];
  run(`const merged = {startTime:'20:00', endTime:'22:00', onSale:true, bookable:true, price:25000, label:'¥250'};
  const morning = {startTime:'08:00', endTime:'09:00', onSale:true, bookable:false, label:'已订'};
  renderMatrix({date:'2099-01-03', columns:['08:00','20:00'], rows:[
    {court:'A2',cells:[morning,null]},
    {court:'B1',cells:[null,merged]},
    {court:'B4',cells:[null,merged]},
  ], summary:{onSale:true, bookable:2, cells:3}})`);
  const values = () => table.children.map((r:any) => Array.from(r.children, (c:any) => c.textContent));
  assert.deepEqual(values(), [
    ['时间', 'B4', 'A2', '可订'], ['08:00–09:00','·','已订','0'], ['20:00–22:00','¥250','·','1'],
  ]);
  const target = table.children[2].children[1];
  assert.match(target.title, /B4 20:00-22:00/);
  target.onclick();
  assert.equal(run('state.selectedCourts[0]'), 'B4');
  assert.equal(el('from').value, '20:00');
  assert.equal(el('to').value, '22:00');
  el('matrix-fold').onclick();
  assert.deepEqual(values()[0], ['时间','B1','B4','A2','可订']);
  assert.equal(table.children[2].children.at(-1).textContent, '2');
  assert.match(table.children[2].children[2].title, /B4 20:00-22:00/);
});

test('矩阵按区和数字排序，实际整点分段，悬停只高亮对应场地列', () => {
  const { run, el, table } = matrixPage();
  run(`const columns = ['17:00','18:00','19:00','20:00','22:00'];
    const rows = ['A10','V1','B7','A2','B2','A9'].map(court => ({court,
      cells:columns.map((startTime,i)=>({startTime, endTime:columns[i+1] ?? '23:00', inventory:1, onSale:false,bookable:false}))}));
    renderMatrix({date: '2099-01-03', rows, columns, summary:{onSale:false,bookable:0,cells:30}})`);
  el('matrix-fold').onclick();
  const head = table.children[0];
  assert.deepEqual(Array.from(head.cells, (c:any) => c.textContent), ['时间','B2','B7','A2','A9','A10','V1','有库存']);
  assert.equal(run('rows.map(r => r.court).join()'), 'A10,V1,B7,A2,B2,A9');
  for (const row of table.rows) {
    assert.deepEqual(Array.from(row.cells, (c:any) => c.dataset.zoneStart === 'true'),
      [false,false,false,true,false,false,true,false]);
  }
  assert.deepEqual(table.rows.slice(1).map((r:any) => r.dataset.timeBreak === 'true'), [false,true,false,true,true]);
  const cell = table.rows[2].cells[3];
  cell.onmouseenter({type:'mouseenter', currentTarget:cell});
  assert.ok(table.rows.every((row:any) => row.cells[3].classList['col-hover'] && !row.cells[2].classList['col-hover']));
  cell.onmouseleave({type:'mouseleave', currentTarget:cell});
  assert.ok(table.rows.every((row:any) => !row.cells[3].classList['col-hover']));
});

test('同一天分批开售时，右侧始终分列展示可订和未开售库存，未知不当零', () => {
  const {run, table} = matrixPage();
  run(`const current = {startTime:'10:00',endTime:'11:00',onSale:true,bookable:true,label:'¥125',price:12500};
    const off = {startTime:'11:00',endTime:'12:00',onSale:false,bookable:false,inventory:1};
    renderMatrix({date:'2099-01-03',columns:['10:00','11:00','12:00'],rows:[
      {court:'B4', cells:[current,off,{...current,startTime:'12:00',endTime:'13:00'}]},
      {court:'B5', cells:[null,{...off,inventory:null},{...off,startTime:'12:00',endTime:'13:00'}]}
    ],summary:{onSale:true,bookable:2,cells:5}})`);
  assert.deepEqual(table.rows.map((r:any) => r.cells.at(-1).textContent),
    ['可订 / 库存', '1 / —', '— / 1+', '1 / 1']);
});

test('指定组合的任务卡按顺序展示单场连订和双场，只列实际授权的金额', () => {
  const { run } = page();
  run(`const special = {
    id:'priorities', date:'2099-01-03', mode:'release', status:'waiting', confirm:true, fast:true, logs:[],
    releaseAt:Date.now()+600000,createdAt:Date.now(),maxPrice:50000,maxCardPayment:44000,allowFullPrice:true,cardPay:true,
    plan:{zoneFirst:true,courtsNeeded:2,courts:['B7','B4','B3','B2'],windows:[['14:00','18:00'],['10:00','12:00']],
      choices:[
       {window:['14:00','18:00'],courts:['B7']},{window:['14:00','18:00'],courts:['B4']},
       {window:['10:00','12:00'],courts:['B4','B3']},{window:['10:00','12:00'],courts:['B4','B2']},
       {window:['10:00','12:00'],courts:['B3','B2']}
      ]} }`);
  const html = run('cardHTML(special)');
  assert.match(html, /准点狙击/);
  assert.match(html, /B7 连订 14:00–18:00.*B4 连订 14:00–18:00.*B4\+B3 10:00–12:00.*B4\+B2 10:00–12:00.*B3\+B2 10:00–12:00/);
  assert.match(html, /4 小时.*¥500.*¥440/);
  assert.doesNotMatch(html, /¥250|¥220|2 块优先|先 B 区|1 块兜底/);
  run("special.plan.choices.push({courts:['B2'],window:['10:00','12:00']})");
  assert.match(run('cardHTML(special)'), /2 小时.*¥250.*¥220/);
  assert.equal(run("badgeOf({...special,status:'failed',message:'轮询 30 次，没抢到符合条件的场地'}).text"), '没抢到');
  const booked = run("cardHTML({...special,status:'success',orderId:'example',finishedAt:Date.now(),bookedCourt:'B7',bookedWindow:['14:00','18:00']})");
  assert.match(booked, /已订 1 块/);
  assert.match(booked, /B7 场 · 14:00–18:00/);
  assert.doesNotMatch(booked, /10:00–12:00|已订 2 块/);
});

test('指定组合只展开前五个，单场兜底顺序可查，备单期间也不会铺满屏幕', () => {
  const { run } = page();
  run(`const priority = { id:'priority',date:'2099-01-03', mode:'release',status:'waiting',confirm:true,fast:true,
    createdAt:Date.now()-180000,releaseAt:Date.now()+30000,maxPrice:50000,maxCardPayment:44000,cardPay:true,
    plan:{zoneFirst:true,courtsNeeded:2,courts:['B7','B4','B3','B2'],windows:[['14:00','18:00'],['10:00','12:00'],['12:00','14:00']],
      choices:[{window:['14:00','18:00'],courts:['B7']},{window:['14:00','18:00'],courts:['B4']},
        {window:['10:00','12:00'],courts:['B4','B3']},{window:['10:00','12:00'],courts:['B4','B2']},
        {window:['10:00','12:00'],courts:['B3','B2']},{window:['12:00','14:00'],courts:['B4']},
        {window:['12:00','14:00'],courts:['B2']}]},logs:[]};
    priority.logs.push({text:'备单：'+priority.plan.choices.map(c=>c.courts.join('/')+'（卡后 ¥440）').join(' › ')})`);
  const collapsed = run('cardHTML(priority)');
  assert.match(collapsed, /B3\+B2 10:00–12:00/);
  assert.match(collapsed, /单场兜底/);
  assert.match(collapsed, /data-courts="priority"/);
  assert.doesNotMatch(collapsed, /B2 12:00–14:00/);
  assert.ok((collapsed.match(/class="cand-chip"/g) || []).length <= 5);
  run("taskUI('priority').courtsOpen = true");
  assert.match(run('cardHTML(priority)'), /B4 12:00–14:00.*B2 12:00–14:00/);
});

async function agentPage() {
  const { run, el, check, questions } = page('now');
  const log: string[] = [];
  const requests: { path: string; body: any }[] = [];
  el('agent-log').appendChild = (line: any) => log.push(line.textContent);
  el('agent-log').replaceChildren = () => { log.length = 0; };
  el('agent-card').reset = () => {
    for (const id of ['agent-auto', 'agent-fast', 'agent-pay']) el(id).checked = false;
    el('agent-limit').value = '';
  };
  el('agent-input').focus = () => {};
  el('agent').showModal = () => {};
  el('agent').request = (path: string, body: string) => requests.push({ path, body: JSON.parse(body) });
  run(`
    document.createElement = () => ({});
    state.header = { stadium: { name:'测试馆' } };
    state.config.stadiumId = 2158;
    let action = 'book';
    api = async (path, options) => {
      if (!options) throw new Error('助手初始化不应请求模型信息');
      const body = JSON.parse(options.body);
      $('agent').request(path, options.body);
      if (path === '/api/agent') {
        if (action === 'ask') return {action, text:'哪天？'};
        const params = {date:'2099-12-19',window:['14:00','16:00'],courts:['B7','B4'],courtsNeeded:1,maxPrice:250};
        if (action === 'release') Object.assign(params,{mode:action,daysBefore:2,at:'07:00:00'});
        if (action === 'watch') Object.assign(params,{mode:action,intervalMs:10000,until:'2099-12-18T15:00'});
        const inventory = params.mode ? undefined : {status:'available',available:['B4'],selected:['B4'],totalPrice:25000,cardPrice:22000};
        return {action,params,inventory,stadiumId:2158,expiresAt:Date.parse('2099-12-17'),timing:params.mode ? '测试时刻' : ''};
      }
      if (path === '/api/book') return {order:{status:'UNPAID'},paymentUnknown:true};
      if (path === '/api/task') return {task:{id:'task1',...body,maxPrice:25000}};
      throw new Error(path);
    };
  `);
  run(read('agent.js'));
  await el('agent-open').onclick();
  const send = async (action: string, text = '订场') => {
    run(`action = '${action}'`);
    el('agent-input').value = text;
    await el('agent-compose').onsubmit({ preventDefault() {} });
  };
  const execute = () => el('agent-run').onclick();
  return { run, el, check, log, requests, questions, send, execute };
}

test('客户聊天框不展示或请求模型配置，对话只提交消息', async () => {
  const { requests, send, run, log } = await agentPage();
  assert.doesNotMatch(read('index.html') + read('agent.js'), /agent-(settings|setup|model|key|name|url)|模型设置|API Key|deepseek|apiKey|baseUrl|agent\/config/i);
  assert.equal(requests.length, 0);
  await send('ask');
  assert.deepEqual(requests, [{ path: '/api/agent', body: { messages: [{ role: 'user', content: '订场' }] } }]);
  run("api = async () => { throw new Error('订场助手暂时不可用。'); }");
  await send('ask', '再试试');
  assert.equal(log.at(-1), '订场助手暂时不可用。');
});

test('助手追问、试算、改方案只读，确认前不交易，确认后只订试算命中的场地', async () => {
  const { run, check, el, log, requests, questions, send, execute } = await agentPage();
  check('card-pay');
  await send('ask');
  await send('preview', '周六下午两点到四点');
  assert.equal(el('agent-card').hidden, true);
  assert.deepEqual(requests[1].body.messages.map((m:any) => m.content), ['订场','哪天？','周六下午两点到四点']);
  await send('book', '就订一块');
  assert.deepEqual(requests.map(r => r.path), ['/api/agent','/api/agent','/api/agent']);
  assert.doesNotMatch(JSON.stringify(requests), /13800000000|试算命中/);
  assert.match(el('agent-summary').textContent, /仅订 B4/);
  assert.match(el('agent-summary').textContent, /储值卡试算 ¥220 · 约 8.8 折/);
  run('const originalConfirm = confirm; confirm = () => false');
  await execute();
  assert.equal(requests.length, 3);
  run('confirm = originalConfirm');
  await Promise.all([execute(), execute()]);
  assert.equal(requests.length, 4);
  const book = requests.at(-1)!;
  assert.equal(book.path, '/api/book');
  assert.deepEqual(book.body.courts, ['B4']);
  assert.equal(book.body.cardPay, false);
  assert.match(questions[0], /测试馆.*\n.*2099-12-19/);
  assert.doesNotMatch(questions[0], /B7/);
  assert.match(log.at(-1)!, /支付结果未知/);
  assert.equal(el('agent-card').hidden, true);
});

test('助手定时和捡漏逐次授权，扣卡缺限额拒绝，换方案不沿用旧勾选', async () => {
  const { el, check, requests, questions, send, execute } = await agentPage();
  await send('release');
  check('agent-auto');
  check('agent-fast');
  check('agent-pay');
  await execute();
  assert.equal(requests.length, 1);
  assert.match(el('agent-error').textContent, /扣款上限/);
  el('agent-limit').value = '220';
  await execute();
  const task = requests[1];
  assert.equal(task.path, '/api/task');
  assert.equal(task.body.mode, 'release');
  assert.equal(task.body.confirm, true);
  assert.equal(task.body.fast, true);
  assert.equal(task.body.maxCardPayment, 220);
  assert.equal(task.body.allowFullPrice, false);
  assert.match(questions[0], /测试时刻[\s\S]*极速[\s\S]*250[\s\S]*220/);
  await send('release');
  check('agent-auto');
  check('agent-pay');
  await send('watch', '改成捡漏');
  await execute();
  const watch = requests.at(-1)!.body;
  assert.equal(watch.mode, 'watch');
  assert.equal(watch.until, '2099-12-18T15:00');
  assert.equal(watch.intervalMs, 10000);
  assert.equal(watch.confirm, false);
  assert.equal(watch.cardPay, false);
  assert.equal(watch.fast, undefined);
  assert.equal(questions.length, 1);
});

test('助手请求丢失时撤下原方案，不能重复点击提交', async () => {
  const { run, log, requests, send, execute } = await agentPage();
  await send('book');
  run("let attempts = 0; api = async () => { attempts++; throw new Error('timeout'); }");
  await execute();
  await execute();
  assert.equal(run('attempts'), 1);
  assert.equal(requests.length, 1);
  assert.match(log.at(-1)!, /核对原订单/);
});

test('查看当前任务走本地查询，提示未知订单，任务信息不进入模型对话', async () => {
  const { run, el, log, requests, send } = await agentPage();
  await send('release');
  run(`const originalApi = api;
    api = async (path, options) => path === '/api/tasks' ? {tasks:[
      {date:'2099-01-01',status:'failed',message:'建单结果未知',orderId:'private-order'},
      {date:'2099-01-02',status:'running',mode:'watch',until:Date.parse('2099-01-01'),
        plan:{windows:[['10:00','12:00']],courts:['A4','A3'],courtsNeeded:1},logs:[{text:'private-log'}]}
    ]} : originalApi(path,options)`);
  await el('agent-tasks').onclick();
  assert.equal(el('agent-card').hidden, false);
  assert.match(log.at(-1)!, /建单结果未知[\s\S]*捡漏[\s\S]*A4 › A3/);
  assert.doesNotMatch(log.at(-1)!, /private-/);
  await send('watch', '改成捡漏');
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests[1].body), /private-|结果未知|A4/);
});

test('组合查询只展示实时结果和固定的捡漏草稿，确认前不挂任务', async () => {
  const { el, run, requests, send, execute } = await agentPage();
  run(`const normalApi = api;
    api = async (path, options) => {
      const data = await normalApi(path, options);
      if (path === '/api/agent') {
        data.params.courtsNeeded = 2;
        data.inventory = {status:'insufficient',available:['B7'],selected:[]};
      }
      return data;
    }`);
  await send('watch', '有两块就订，不够就挂捡漏');
  assert.match(el('agent-summary').textContent, /全程可订 1 块[\s\S]*凑不够 2 块/);
  assert.equal(el('agent-auto').checked, false);
  assert.equal(requests.length, 1);
  await execute();
  assert.equal(requests[1].path, '/api/task');
  assert.equal(requests[1].body.confirm, false);
  assert.equal(requests[1].body.courtsNeeded, 2);
  assert.deepEqual(requests[1].body.courts, ['B7', 'B4']);
  assert.equal(requests[1].body.inventory, undefined);
});

test('本地订单和退款预览按当前账号和日期匹配，不回传订单号或触发退款', async () => {
  const { el, run, requests, log, send, execute } = await agentPage();
  run(`const originalApi=api;
    const paths=[];
    let previewId='private-id';
    api=async (path, options)=>{
      paths.push(path);
      if(path==='/api/orders')return {account:'mine',orders:[
        {account:'mine',orderId:'private-id',date:'2099-12-19',courts:['A5'],window:['14:00','16:00'],status:'PAID'},
        {account:'other',orderId:'other-id',date:'2099-12-19',courts:['A7'],window:['14:00','16:00'],status:'PAID'},
      ]};
      if(path==='/api/refund/preview?id=private-id')return {order:{orderId:previewId,status:'PAID'},items:[
        {refundStatus:'NONE',refundMoney:16000},{refundStatus:'FULLY',refundMoney:99900}]};
      const reply=await originalApi(path,options);
      if(action==='refundPreview'||action==='orders')return {action,date:'2099-12-19'};
      return reply;
    }`);
  await send('orders','最近的订单');
  await send('refundPreview','核对可退金额');
  assert.match(log.join(' '),/A5[\s\S]*预计可退 ¥160/);
  assert.doesNotMatch(log.join(' '),/private-id|other-id|A7/);
  assert.equal(el('agent-review').hidden,false);
  await execute();
  const start = log.length;
  run("previewId='other-id'");
  await send('refundPreview','再次核对可退金额');
  assert.match(log.at(-1)!, /未能完成查询/);
  assert.doesNotMatch(log.slice(start).join(' '), /预计可退|private-id|other-id/);
  assert.equal(el('agent-review').hidden,true);
  await send('ask', '你好');
  assert.equal(el('agent-review').hidden,true);
  assert.doesNotMatch(JSON.stringify(requests), /private-id|other-id|A5|A7|可退 ¥160/);
  assert.equal(run("paths.includes('/api/cancel')"), false);
});

test('取消预览及场馆、登录、规则查询由本地页面完成，不执行写入', async () => {
  const { el, run, requests, log, send, execute } = await agentPage();
  run(`state.config.release={daysBefore:2,time:'07:00:00'};
    state.header.stadium={name:'测试馆',address:'测试地址',workdayTime:'08:00',weekendTime:'09:00'};
    const localPaths=[];
    api=async (path,options)=>{
      if(path==='/api/agent') {
        $('agent').request(path,options.body);
        return {action,date:'2099-12-19'};
      }
      localPaths.push(path);
      if(path==='/api/state')return {credentials:{source:'private-source'}};
      if(path==='/api/tasks')return {tasks:[{date:'2099-12-19',status:'waiting',mode:'release',releaseAt:Date.now(),
        id:'private-task',plan:{windows:[['14:00','16:00']],courts:['A4'],courtsNeeded:1}}]};
      throw new Error(path);
    }`);
  for (const a of ['stadium','rules','login','cancelTaskPreview']) await send(a);
  assert.match(log.join(' '), /测试地址[\s\S]*提前 2 天[\s\S]*登录态可用[\s\S]*尚未取消/);
  assert.equal(el('agent-review').hidden,false);
  await execute();
  assert.equal(run('localPaths.join()'),'/api/state,/api/tasks');
  assert.doesNotMatch(JSON.stringify(requests),/private-|测试地址|A4/);
});

/** 替换页面的 api()，记录请求。reply 按路径返回数据，抛错模拟请求失败。 */
function recorded(mode: string, reply: (path: string, body?: any) => unknown) {
  const view = page(mode);
  const calls: [string, any][] = [];
  view.el('page').api = async (path: string, options?: { body: string }) => {
    const body = options && JSON.parse(options.body);
    calls.push([path, body]);
    return reply(path, body);
  };
  view.run(`document.querySelector = () => null; api = (path, options) => $('page').api(path, options)`);
  return { ...view, calls, posts: () => calls.filter(([, body]) => body) };
}

test('网页取消和退款预览回包串单或缺号时，不弹确认、不提交、不更新状态', async () => {
  for (const status of ['UNPAID', 'PAID']) for (const orderId of ['other-1234', undefined, 1234]) {
    const { run, el, questions, calls } = recorded('now', () => ({
      order: { orderId, status, payment: 22000 }, items: [{ subOrderId: 's1', refundMoney: 22000, refundStatus: 'NONE' }],
    }));
    await run("refundOrder('1234')");
    assert.deepEqual(calls, [['/api/refund/preview?id=1234', undefined]]);
    assert.deepEqual(questions, []);
    assert.equal(run('state.orderLive.size'), 0);
    assert.match(el('toast').textContent, /订单号.*核对/);
    assert.doesNotMatch(el('toast').textContent, /1234/);
  }
});

test('取消和退款提交确认框里展示的动作、场次和金额，收不到结果时不重发', async () => {
  const item = (subOrderId: unknown, refundMoney: number, refundStatus = 'NONE') => ({ subOrderId, refundMoney, refundStatus });
  let preview: any = { order: { orderId: 'o1', status: 'UNPAID' }, items: [] };
  let failure: Error | undefined;
  const { run, el, questions, posts } = recorded('now', (path, body) => {
    if (path.startsWith('/api/refund/preview')) return preview;
    if (path !== '/api/cancel') return { order: preview.order };
    if (failure) throw failure;
    return { action: body.action === 'close' ? 'closed' : 'refunded', message: '完成' };
  });
  await run("refundOrder('o1')");
  assert.equal(el('toast').textContent, '完成');
  assert.match(questions.at(-1)!, /还没支付.*\n要取消它/);
  assert.deepEqual(posts(), [['/api/cancel', { orderId: 'o1', action: 'close' }]]);

  preview = { order: { orderId: 'o1', status: 'PAID', payment: 44000 }, items: [item('s1', 22000), item(2, 11000), item('s0', 5000, 'FULLY')] };
  await run("refundOrder('o1')");
  assert.match(questions.at(-1)!, /申请退款 ¥330/);
  const refund = ['/api/cancel', { orderId: 'o1', action: 'refund', subOrderIds: ['s1', '2'], refundMoney: 33000,
    refundItems: [{ subOrderId: 's1', refundMoney: 22000 }, { subOrderId: '2', refundMoney: 11000 }] }];
  assert.deepEqual(posts().slice(1), [refund]);
  assert.equal(el('toast').textContent, '完成');

  // 用户在确认框里取消时不提交。
  run('const agreed = confirm; confirm = () => false');
  await run("refundOrder('o1')");
  assert.equal(posts().length, 2);
  run('confirm = agreed');

  failure = new TypeError('Failed to fetch');
  await run("refundOrder('o1')");
  assert.equal(posts().length, 3);
  assert.match(el('toast').textContent, /核对.*不要重复提交/);
  failure = Object.assign(new Error('可退场次或金额已变化，未申请退款，请重新核对'), { status: 400 });
  await run("refundOrder('o1')");
  assert.equal(posts().length, 4);
  assert.match(el('toast').textContent, /已变化/);
});

test('退款返回 200 但正文断流或回执不符，提示核对且不重发', async () => {
  for (const raw of ['{"action":"refu', '', '{}', 'null', '{"action":"closed","message":"已取消"}', '{"action":"refunded","message":"  "}']) {
    const { run, el } = page('now');
    const calls: string[] = [];
    el('page').fetch = async (url: string) => {
      calls.push(url);
      if (url.startsWith('/api/refund/preview')) return Response.json({
        order: { orderId: 'o1', status: 'PAID', payment: 22000 },
        items: [{ subOrderId: 's1', refundMoney: 22000, refundStatus: 'NONE' }],
      });
      return new Response(raw, { status: 200 });
    };
    run("document.querySelector = () => null; fetch = $('page').fetch");
    await run("refundOrder('o1')");
    assert.match(String(el('toast').textContent), /核对.*不要重复提交/, raw);
    assert.deepEqual(calls, ['/api/refund/preview?id=o1', '/api/cancel']);
  }
});

test('任务取消遇到 200 断流也不能显示取消成功', async () => {
  const { run, el } = page();
  run("fetch = async () => ({ok:true, status:200, json:async () => { throw new TypeError('stream lost') }})");
  await run("onTasksClick({ target: { closest: () => ({ dataset: {cancelYes:'mock'} }) } })");
  assert.match(el('toast').textContent, /核对.*不要重复提交/);
});

test('旧任务列表回包不能覆盖取消后刷新的状态', async () => {
  const { run } = page();
  await run(`const earlier = Promise.withResolvers();
    renderTasks = data => { state.tasks = data.tasks; };
    api = () => earlier.promise;
    const pending = fetchTasks();
    api = async () => ({ now: Date.now(), tasks: [{id:'mock', status:'cancelled'}] });
    fetchTasks()`);
  await run(`earlier.resolve({now: Date.now(), tasks: [{id:'mock', status:'waiting'}]}); pending`);
  assert.equal(run('state.tasks[0].status'), 'cancelled');
});

test('任务取消仅在回执对应原任务且已取消时显示成功', async () => {
  for (const task of [undefined, { id: 'other', status: 'cancelled' }, { id: 'mock', status: 'waiting' }, { id: 'mock', status: 'cancelled' }]) {
    const { run, el } = page();
    run(`fetch = async () => ({ok:true, json:async () => (${JSON.stringify({ task })})})`);
    await run("onTasksClick({ target: { closest: () => ({ dataset: {cancelYes:'mock'} }) } })");
    const confirmed = task?.id === 'mock' && task.status === 'cancelled';
    assert.match(el('toast').textContent, confirmed ? /任务已取消/ : /取消未确认/);
  }
});

test('移除按钮和清理已结束照常可用，只有点过“已核对”的才带上确认', async () => {
  const { run, calls, questions } = recorded('schedule', () => ({ ok: true }));
  const task = (id: string, extra: object) => ({ id, date: '2099-01-03', mode: 'release', status: 'failed', message: '没抢到', releaseAt: 1, createdAt: 1,
    maxPrice: 1, plan: { windows: [['14:00', '16:00']], courts: ['B3'], courtsNeeded: 1 }, logs: [], ...extra });
  const tasks = [
    task('missed', {}), task('cancelled', { status: 'cancelled', message: '' }), task('unknown', { creatingAt: 1, message: '建单结果未知' }),
    // 旧记录只留下在途标记，服务端同样按结果未知处理。
    task('marked', { creatingAt: 1 }), task('paying', { status: 'success', orderId: 'demo', paymentUnknown: true }),
    task('waiting', { status: 'waiting', message: '' }), task('creating', { status: 'running', creatingAt: 1, message: '' }),
  ];
  run(`state.tasks = ${JSON.stringify(tasks)}`);
  const foot = (id: string) => run(`footHTML(state.tasks.find(t => t.id === '${id}'))`);
  for (const id of ['missed', 'cancelled']) assert.match(foot(id), new RegExp(`data-remove="${id}">移除<`));
  for (const id of ['unknown', 'marked', 'paying']) assert.match(foot(id), new RegExp(`data-remove="${id}" data-strong="1">已核对，移除<`));
  for (const id of ['waiting', 'creating']) assert.doesNotMatch(foot(id), /data-remove/);

  await run('clearFinishedTasks()');
  assert.deepEqual(calls.splice(0), [['/api/task/remove', { id: 'missed' }], ['/api/task/remove', { id: 'cancelled' }]]);
  const click = (dataset: object) => run(`onTasksClick({ target: { closest: () => ({ dataset: ${JSON.stringify(dataset)} }) } })`);
  await click({ remove: 'missed' });
  assert.equal(questions.length, 0);
  run('window = { confirm }');
  await click({ remove: 'unknown', strong: '1' });
  assert.match(questions[0], /已经到小程序.*核对过/);
  await click({ cancelYes: 'waiting' });
  assert.deepEqual(calls.splice(0), [['/api/task/remove', { id: 'missed' }], ['/api/task/remove', { id: 'unknown', verified: true }], ['/api/task/cancel', { id: 'waiting' }]]);
  run('window = { confirm: () => false }');
  await click({ remove: 'unknown', strong: '1' });
  assert.deepEqual(calls, []);
});

test('主页面和助手确认卡提交自动建单时，都写明日期、时段、场地、块数和原价上限', async () => {
  const bodies: any[] = [];
  const now = page('now');
  await now.el('book').onclick();
  bodies.push(now.requests[0]);
  for (const [mode, button] of [['schedule', 'task'], ['watch', 'watch']]) for (const weekend of [false, true]) {
    const { el, check, requests } = page(mode);
    check('weekend-plan', weekend);
    check(button + '-confirm');
    await el(button + '-add').onclick();
    bodies.push(requests[0]);
  }
  for (const action of ['book', 'release', 'watch']) {
    const { check, requests, send, execute } = await agentPage();
    await send(action);
    if (action !== 'book') check('agent-auto');
    await execute();
    bodies.push(requests.at(-1)!.body);
  }
  assert.equal(bodies.length, 8);
  for (const body of bodies) {
    assert.equal(body.confirm, true);
    for (const value of [body.date, body.windows ?? body.window, body.courts, body.courtsNeeded, body.maxPrice]) assert.ok(value, JSON.stringify(body));
  }
});

test('刷新时订场范围变化清空主表单场地、金额和授权，不能借旧表单提交', async () => {
  const { run, el, requests } = page();
  const header = { agentScope: 'new', today: '2099-01-01', days: [{ date: '2099-01-03' }], stadium: {},
    config: { maxPrice: 50000, cardPay: true, release: { daysBefore: 2, time: '07:00:00', tzOffset: '+08:00' } } };
  const grants = ['task-confirm','task-fast','watch-confirm','card-pay','allow-full-price','weekend-plan','weekend-pair'];
  const limits = ['book-max','task-max','watch-max','card-max','task-margin'];
  for (const id of grants) el(id).checked = true;
  for (const id of limits) el(id).value = '390';
  await run(`state.initialized = true;
    state.header = {agentScope:'old'};
    renderDates = loadMatrix = () => {};
    const originalApi = api;
    api = (path, options) => path === '/api/state' ? ${JSON.stringify(header)} : originalApi(path, options);
    refreshAll()`);
  for (const id of grants) assert.equal(el(id).checked, false);
  for (const id of limits) assert.equal(el(id).value, '');
  assert.equal(run('state.selectedCourts.length'), 0);
  assert.doesNotMatch(el('toast').textContent ?? '', /无效|失败|Error/);
  await el('task-add').onclick();
  assert.deepEqual(requests, []);
});
