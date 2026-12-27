import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

// 真实路由、调度和落盘，目录与用户数据隔离。网关只允许下列模拟响应。
test('本地服务的多时段预约和真实交易授权', async (ctx) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'court-routes-'));
  const src = path.join(dir, 'src');
  fs.cpSync(path.dirname(fileURLToPath(import.meta.url)), src, { recursive: true, filter: f => !f.endsWith('.test.ts') });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const config = await import(path.join(src, 'config.ts'));
  config.saveConfig({ ...config.DEFAULT_CONFIG, contactMobile: '13800000000', cardPay: true });
  config.saveCredentials({ xCentreToken: 'test', c: 'test', altySsoToken: 'test' });
  const { MtopClient } = await import(path.join(src, 'mtop.ts'));
  const writes: string[] = [];
  const unopened = (hour: number, inventory?: unknown, lock = false) => ({
    startTime: hour + ':00', endTime: (hour + 1) + ':00', inventory, lock, price: 12500,
    inSell: 'NO_AVALIABLE_FOR_SALE', reserveId: 'test-' + hour, commodityId: 'test', pieceId: hour,
  });
  ctx.mock.method(MtopClient.prototype, 'call', async (name: string) => {
    if (name.endsWith('front.get.stadium.detail')) return { data: { name: '测试馆' } };
    if (name.endsWith('reserve.queryDailySummary')) return { data: { result: [] } };
    if (name.endsWith('user.my.info')) return { data: { mobile: '13800000000' } };
    if (name.endsWith('reserve.matrix.price')) return { data: { records: [
      { name: 'B3', rowList: [{ startTime: '14:00', endTime: '16:00', inventory: 1, price: 25000,
        commodityId: 'test', pieceId: 1, reserveId: 'test', inSell: 'AVALIABLE_FOR_SALE' }] },
      { name: 'B7', rowList: [unopened(8, 1), unopened(9, 0), unopened(10, 1, true),
        unopened(11), unopened(12, '1'), unopened(13, 2)] },
    ] } };
    if (name.endsWith('checkSelectedPiece')) return { data: { canReserve: true, orderPrice: { originPrice: 25000, discountedPrice: 25000 } } };
    if (name.endsWith('condition.check')) return { data: { isPass: true } };
    if (name.endsWith('getTotalDiscountItems')) return { data: { discountItems: [] } };
    if (name.endsWith('optimumDiscountCalculate')) return { data: { discountInOrderDetail: {
      originPrice: 25000, discountedPrice: 22000, discountItems: [{ discountType: 'CARDS', code: 'test' }],
    } } };
    writes.push(name);
    if (name.endsWith('order.create')) return { data: { order: { orderId: 'fake', companyId: 1, status: 'UNPAID', price: 25000 } }, raw: {} };
    if (name.endsWith('startCardPay')) return { data: { status: 'PAID', payment: 22000 } };
    throw new Error(name);
  });
  let server!: http.Server;
  const listen: (this: http.Server, port: number, host: string) => http.Server = http.Server.prototype.listen;
  const intercept = ctx.mock.method(http.Server.prototype, 'listen', function (this: http.Server) {
    server = this;
    return listen.call(this, 0, '127.0.0.1');
  });
  ctx.mock.method(console, 'log', ctx.diagnostic.bind(ctx));
  await import(path.join(src, 'server.ts'));
  intercept.mock.restore();
  if (!server.listening) await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const request = async (route: string, body?: unknown) => {
    const res = await fetch('http://127.0.0.1:' + addr.port + '/api/' + route, body ?
      { method: 'POST', body: JSON.stringify(body) } : {});
    return { status: res.status, data: await res.json() };
  };
  ctx.after(async () => {
    const { data } = await request('tasks');
    for (const t of data.tasks) if (['waiting', 'running'].includes(t.status)) await request('task/cancel', { id: t.id });
    server.close();
    await new Promise(r => setTimeout(r, 550));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = { date: '2099-12-19', window: ['14:00','16:00'], courts: ['B3'], courtsNeeded: 1, confirm: true, maxPrice: 250 };
  await ctx.test('旧任务日志和诊断脱敏，查单字段与原记录保持原值', async t => {
    const { Scheduler } = await import(path.join(src, 'scheduler.ts'));
    const original = {
      id: 'old', orderId: 'mock-order-9876', message: '建单 mock-order-9876，¥500',
      logs: [{ at: 1, text: 'B4 13800000000，token=private-login' }],
    };
    t.mock.method(Scheduler.prototype, 'view', () => [original]);
    const [task] = (await request('tasks')).data.tasks;
    assert.equal(task.orderId, original.orderId);
    assert.doesNotMatch(JSON.stringify([task.logs, task.message]), /mock-order|private-login|13800000000/);
    assert.match(task.message, /9876.*¥500/);
    assert.match(original.logs[0].text, /private-login/);
  });
  await ctx.test('首页读取旧探测日志时只返回已脱敏的最近六条', async () => {
    const file = path.join(dir, 'data', 'token-life.log');
    const lines = ['第一条', 'OK', 'ERR token=private-session', 'ERR Cookie: private-cookie',
      'ERR orderId=private-order', 'ERR 13800000000', 'FAIL x-centre-token=private-login'];
    fs.writeFileSync(file, lines.join('\n'));
    const { status, data } = await request('state');
    assert.equal(status, 200);
    assert.equal(data.watch.length, 6);
    assert.equal(data.watch[0], 'OK');
    assert.doesNotMatch(data.watch.join('\n'), /private-|13800000000/);
    assert.equal(fs.readFileSync(file, 'utf8'), lines.join('\n'));
    assert.equal((await request('matrix?date=2099-02-31')).status, 400);
  });
  await ctx.test('客户不能查看、修改或覆盖服务端模型配置，聊天只生成方案', async (t) => {
    const file = path.join(dir, 'agent.local.json');
    const messages = [{ role: 'user', content: '2099-12-19 14-16 点，B3 一块，定时抢场' }];
    assert.equal((await request('agent')).status, 404);
    for (const raw of [null, 'invalid json']) {
      if (raw) fs.writeFileSync(file, raw);
      const unavailable = await request('agent', { messages });
      assert.equal(unavailable.status, 400);
      assert.match(unavailable.data.error, /助手暂时不可用/);
      assert.doesNotMatch(unavailable.data.error, /配置|agent\.local|API Key|模型/i);
    }
    let calls = 0;
    const model = http.createServer(async (req, res) => {
      calls++;
      let body = '';
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body);
      assert.equal(input.model, 'test');
      assert.equal(input.tool_choice, 'required');
      assert.ok(input.tools.every((t: any) => t.type === 'function'));
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer fake-key');
      const { confirm, ...plan } = base;
      const last = input.messages.at(-1);
      const name = calls === 1 ? 'prepareReleaseTask' : calls === 2 ? 'queryAvailableCourts'
        : calls === 3 ? 'queryCardPrice' : 'prepareBooking';
      if (calls > 2) {
        assert.equal(last.role, 'tool');
        assert.equal(last.tool_call_id, 'call-' + (calls - 1));
        assert.doesNotMatch(last.content, /fake|test|13800000000|reserveId|mobile|cardId/);
        assert.equal(JSON.parse(last.content).totalYuan, 250);
        if (calls === 4) assert.equal(JSON.parse(last.content).cardYuan, 220);
      }
      const message = { tool_calls: [{ id: 'call-' + calls, type: 'function',
        function: { name, arguments: JSON.stringify(calls <= 2 ? plan : {}) } }] };
      res.end(JSON.stringify({ choices: [{ message }] }));
    });
    model.listen(0, '127.0.0.1');
    await once(model, 'listening');
    t.after(() => { model.close(); fs.unlinkSync(file); });
    const addr = model.address();
    assert.ok(addr && typeof addr === 'object');
    const host = '127.0.0.1:' + addr.port;
    const baseUrl = 'http://' + host + '/v1';
    const settings = { baseUrl, model: 'test', apiKey: 'fake-key' };
    fs.writeFileSync(file, JSON.stringify(settings));
    const override = { baseUrl: 'https://example.test/v1', model: 'other', apiKey: 'replacement' };
    assert.equal((await request('agent')).status, 404);
    assert.equal((await request('agent/config', override)).status, 404);
    assert.equal((await request('agent', { messages, ...override })).status, 400);
    assert.equal(calls, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), settings);
    const reply = await request('agent', { messages });
    assert.equal(reply.status, 200);
    assert.equal(calls, 1);
    assert.equal(reply.data.params.mode, 'release');
    assert.doesNotMatch(JSON.stringify(reply.data), /fake-key|confirm|cardPay|mobile/);
    const composite = await request('agent', { messages:[{role:'user', content:'2099-12-19 14-16 点，B3 一块，先查余场、卡价，有场就订'}] });
    assert.equal(composite.status, 200, composite.data.error);
    assert.equal(calls, 4);
    assert.equal(composite.data.action, 'book');
    assert.deepEqual(composite.data.inventory.selected, ['B3']);
    assert.equal(composite.data.inventory.cardPrice, 22000);
    assert.doesNotMatch(JSON.stringify(composite.data), /fake-key|confirm|cardPay|mobile|reserveId|discountItems/);
    assert.deepEqual((await request('tasks')).data.tasks, []);
    assert.deepEqual(writes, []);
  });
  const weekend = { ...base, window: undefined, windows: [['14:00','16:00'],['10:00','12:00'],['12:00','14:00'],['16:00','18:00']],
    zoneFirst: true, fast: true, cardPay: true, maxCardPayment: 220, allowFullPrice: false };
  await ctx.test('未开售场次分别返回库存与锁定状态，缺失或异常库存未知，不改变可订状态', async () => {
    const { status, data } = await request('matrix?date=2099-12-19');
    assert.equal(status, 200);
    const [b3, b7] = data.rows;
    const cells = b7.cells.slice(0, 6);
    assert.deepEqual(cells.map((c: any) => c.inventory), [1, 0, 1, null, null, null]);
    assert.deepEqual(cells.map((c: any) => c.locked), [false, false, true, false, false, false]);
    assert.ok(cells.every((c: any) => !c.onSale && !c.bookable && c.label === '未开售' && c.cardPrice === null));
    assert.equal(b7.cells[6], null);
    assert.equal(b3.cells[6].bookable, true);
    assert.equal(b3.cells[6].label, '¥250');
    assert.equal(b3.cells[6].inventory, undefined);
    assert.equal(data.summary.bookable, 1);
  });
  await ctx.test('原价超限或未确认禁止网页下单', async () => {
    assert.equal((await request('book', { ...base, maxPrice: 50 })).status, 400);
    assert.equal((await request('book', { ...base, confirm: false })).status, 400);
    assert.deepEqual(writes, []);
  });
  await ctx.test('拒绝歧义类型、冲突窗口、非法价格和排除场地', async () => {
    for (const patch of [{ confirm: 'false' }, { maxPrice: 'invalid' }, { maxPrice: 0 }, { maxPrice: 5000 },
      { maxCardPayment: 251 }, { window: ['12:00','14:00'] }, { windows: [] }, { courts: ['A1'] },
      { windows: [['16:00','15:00']] }, { courts: ['B2','B2'] }, { date: '2099-02-31' }]) {
      assert.equal((await request('task', { ...weekend, ...patch })).status, 400, JSON.stringify(patch));
    }
  });
  await ctx.test('四窗口和两项限额落盘，禁止同日重复及跨入口建单', async () => {
    const res = await request('task', weekend);
    assert.equal(res.status, 200, res.data.error);
    const [saved] = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'tasks.json'), 'utf8'));
    assert.deepEqual(saved.plan.windows, weekend.windows);
    assert.equal(saved.plan.zoneFirst, true);
    assert.equal(saved.cardPay, true);
    assert.equal(saved.allowFullPrice, false);
    assert.equal(saved.maxCardPayment, 22000);
    assert.equal(saved.maxPrice, 25000);
    assert.ok(saved.accountKey);
    assert.equal(res.data.task.accountKey, undefined);
    assert.equal(res.data.task.mobile, undefined);
    const visible = (await request('tasks')).data.tasks.find((t: any) => t.id === saved.id);
    assert.equal(visible.accountKey, undefined);
    assert.equal(visible.mobile, undefined);
    assert.equal((await request('task', weekend)).status, 400);
    assert.equal((await request('book', base)).status, 400);
    await request('task/cancel', { id: saved.id });
  });
  await ctx.test('等待中单场原位升级为优先两块，校验账号和时间，复盘保留同一 ID', async () => {
    const plan = { ...weekend, courts: ['B7','B4'], date: '2099-12-20', allowFullPrice: true };
    const original = await request('task', plan);
    assert.equal(original.status, 200);
    const id = original.data.task.id;
    try {
      const revised = { ...plan, replaceId: id, courtsNeeded: 2, allowSingleFallback: true, maxCardPayment: 440, maxPrice: 500 };
      for (const patch of [{ replaceId:'invalid' }, { daysBefore: 3 }, { fast: false }, { confirm: false }, { mode: 'watch' }]) {
        assert.equal((await request('task', { ...revised, ...patch })).status, 400);
      }
      const result = await request('task', revised);
      assert.equal(result.status, 200, result.data.error);
      assert.equal(result.data.task.id, id);
      assert.equal(result.data.task.releaseAt, original.data.task.releaseAt);
      const saved = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'tasks.json'), 'utf8'));
      const active = saved.filter((t: any) => t.status === 'waiting');
      assert.equal(active.length, 1);
      assert.equal(active[0].id, id);
      assert.equal(active[0].maxCardPayment, 44000);
      assert.equal(active[0].plan.allowSingleFallback, true);
      assert.equal((await request('task', revised)).status, 400);
      assert.equal(writes.length, 0);
    } finally {
      await request('task/cancel', { id });
    }
  });
  await ctx.test('周末可明确授权优先两块，单场兜底；拒绝错误开关或普通下单绕过', async () => {
    const flex = { ...weekend, courts: ['B7','B4'], courtsNeeded: 2, allowSingleFallback: true,
      maxCardPayment: 440, maxPrice: 500, allowFullPrice: true };
    for (const invalid of [{allowSingleFallback: 'true'}, {allowSingleFallback: false},
      {courtsNeeded: 1}, {zoneFirst: false}, {maxPrice: 501}, {maxCardPayment: 501}]) {
      assert.equal((await request('task', {...flex, ...invalid})).status, 400);
    }
    assert.equal((await request('book', flex)).status, 400);
    const res = await request('task', flex);
    assert.equal(res.status, 200, res.data.error);
    const id = res.data.task.id;
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'tasks.json'), 'utf8')).find((t: any)=>t.id===id);
    assert.equal(saved.plan.allowSingleFallback, true);
    assert.equal(saved.plan.courtsNeeded, 2);
    assert.deepEqual(saved.plan.windows, weekend.windows);
    assert.equal(saved.maxPrice, 50000);
    assert.equal(saved.maxCardPayment, 44000);
    assert.equal(saved.fast, true);
    assert.equal(saved.allowFullPrice, true);
    assert.ok(saved.logs.some((l: any) => l.text.includes('准点狙击')));
    assert.equal((await request('task', flex)).status, 400);
    await request('task/cancel', { id });
  });
  await ctx.test('保留原 ID 和开售时间，把周末任务替换为有序的整单组合', async () => {
    const initial = { ...weekend, courts: ['B7', 'B4', 'B3', 'B2'], courtsNeeded: 2, allowSingleFallback: true,
      maxCardPayment: 440, maxPrice: 500, allowFullPrice: true };
    const { data: { task } } = await request('task', initial);
    const afternoon = { window: ['14:00', '18:00'], courts: ['B7'] };
    const morning = { window: ['10:00', '12:00'], courts: ['B4', 'B3'] };
    const choices = [afternoon, { ...afternoon, courts: ['B4'] }, morning,
      { ...morning, courts: ['B4','B2'] }, { ...morning, courts: ['B3','B2'] }];
    const update = { replaceId: task.id, date: initial.date, choices, fast: true, confirm: true,
      cardPay: true, maxPrice: 500, maxCardPayment: 440, allowFullPrice: true };
    try {
      for (const invalid of [{ choices: [] }, { choices: [null] }, { choices: [morning, morning] },
        { choices: [{ ...afternoon, courts: ['B7','B4'] }] }, { choices: [{ ...morning, courts: ['B4','B4'] }] },
        { choices: [{ ...afternoon, courts: ['A2'] }] }, { choices: [{ ...afternoon, window:['14:00','17:00'] }] },
        { choices: [{ ...afternoon, courts:['B1'] }] }, { mode:'watch' }, { maxCardPayment:450 },
        { maxPrice:400 }, { window: morning.window }, { allowSingleFallback:true }, { replaceId: undefined }]) {
        assert.equal((await request('task', { ...update, ...invalid })).status, 400, JSON.stringify(invalid));
      }
      assert.equal((await request('book', update)).status, 400);
      const res = await request('task', update);
      assert.equal(res.status, 200, res.data.error);
      const saved = res.data.task;
      assert.equal(saved.id, task.id);
      assert.equal(saved.releaseAt, task.releaseAt);
      assert.equal(saved.deadlineAt, task.deadlineAt);
      assert.equal(saved.maxPrice, 50000);
      assert.equal(saved.maxCardPayment, 44000);
      assert.deepEqual(saved.plan.choices, choices);
      assert.deepEqual(saved.plan.windows, [afternoon.window, morning.window]);
      assert.deepEqual(saved.plan.courts, ['B7','B4','B3','B2']);
      assert.ok(!saved.plan.allowSingleFallback);
      const active = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'tasks.json'), 'utf8'))
        .filter((t: any) => t.status === 'waiting');
      assert.equal(active.length, 1);
      assert.deepEqual(active[0].plan, saved.plan);
      assert.equal(writes.length, 0);
    } finally {
      await request('task/cancel', { id: task.id });
    }
  });
  await ctx.test('法定节假日或工作日白天也可挂优先两块并走准点狙击，仍限制时段和白名单', async () => {
    const holiday = {
      ...weekend, date: '2099-12-18', windows: [['10:00', '12:00']],
      courts: ['B7', 'B6', 'B5', 'B4', 'B3', 'B2', 'A7', 'A6', 'A5', 'A4', 'A3', 'A2'],
      courtsNeeded: 2, allowSingleFallback: true, maxPrice: 500, maxCardPayment: 440, allowFullPrice: false,
    };
    for (const invalid of [{ windows: [['20:00', '22:00']] }, { courts: ['B7', 'B1'] }, { courts: ['B7', 'A1'] }]) {
      assert.equal((await request('task', { ...holiday, ...invalid })).status, 400, JSON.stringify(invalid));
    }
    const res = await request('task', holiday);
    assert.equal(res.status, 200, res.data.error);
    const id = res.data.task.id;
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'tasks.json'), 'utf8')).find((t: any) => t.id === id);
      assert.equal(saved.date, '2099-12-18');
      assert.deepEqual(saved.plan.windows, [['10:00', '12:00']]);
      assert.equal(saved.plan.courtsNeeded, 2);
      assert.equal(saved.plan.zoneFirst, true);
      assert.equal(saved.plan.allowSingleFallback, true);
      assert.equal(saved.maxPrice, 50000);
      assert.equal(saved.maxCardPayment, 44000);
      assert.equal(saved.allowFullPrice, false);
      assert.ok(saved.logs.some((l: any) => l.text.includes('准点狙击')));
    } finally {
      await request('task/cancel', { id });
    }
  });
  await ctx.test('工作日任务可单独设首发提前量，非整数或超范围拒绝', async () => {
    const weekday = { ...base, date: '2099-12-21', window: ['20:00','22:00'], fast: true,
      cardPay: true, maxCardPayment: 220, allowFullPrice: false };
    for (const snipeMarginMs of ['-185', -185.5, -1001, 1001, null]) {
      assert.equal((await request('task', { ...weekday, snipeMarginMs })).status, 400, String(snipeMarginMs));
    }
    const res = await request('task', { ...weekday, snipeMarginMs: -185 });
    assert.equal(res.status, 200, res.data.error);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'tasks.json'), 'utf8'))
      .find((t: any) => t.id === res.data.task.id);
    try {
      assert.equal(saved.snipeMarginMs, -185);
      assert.equal(res.data.task.snipeMarginMs, -185);
      assert.ok(saved.logs[0].text.includes('首发提前量 -185ms'));
    } finally {
      await request('task/cancel', { id: saved.id });
    }
  });
  await ctx.test('定时任务保留开售秒数，取消未确认时提示重试并保留同日保护', async () => {
    const plan = { ...base, date: '2099-12-24', daysBefore: 2, at: '07:00:35' };
    const { task } = (await request('task', plan)).data;
    const file = path.join(dir, 'data', 'tasks.json');
    const stored = () => JSON.parse(fs.readFileSync(file, 'utf8')).find((t: any) => t.id === task.id);
    assert.equal(stored().releaseAt, Date.parse('2099-12-22T07:00:35+08:00'));
    assert.match(task.releaseText, /07:00:35（07:00:35，提前 2 天）/);
    fs.mkdirSync(file + '.tmp');
    try {
      const res = await request('task/cancel', { id: task.id });
      assert.equal(res.status, 400);
      assert.match(res.data.error, /取消未确认/);
      assert.equal(stored().status, 'waiting');
      const pending = (await request('tasks')).data.tasks.find((t: any) => t.id === task.id);
      assert.match(pending.message, /取消未确认/);
      assert.ok(!pending.logs.some((l: any) => l.text === '已手动取消'));
    } finally {
      fs.rmdirSync(file + '.tmp');
    }
    assert.match((await request('task/remove', { id: task.id, verified: true })).data.error, /取消未确认/);
    assert.equal((await request('task', plan)).status, 400);
    assert.equal((await request('task/cancel', { id: task.id })).data.task.status, 'cancelled');
    assert.equal(stored().status, 'cancelled');
    assert.equal(writes.length, 0);
  });
  await ctx.test('全局有卡但单次未授权支付，双击提交也只生成一张待付单', async () => {
    writes.length = 0;
    const results = await Promise.all([request('book', base), request('book', base)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200,400]);
    assert.equal(writes.length, 1);
    assert.ok(writes[0].endsWith('order.create'));
  });
});
