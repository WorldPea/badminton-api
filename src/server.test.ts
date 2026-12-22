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
  const listen = http.Server.prototype.listen;
  const intercept = ctx.mock.method(http.Server.prototype, 'listen', function (this: http.Server) {
    server = this;
    return listen.call(this, 0, '127.0.0.1');
  });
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
  await ctx.test('助手只生成方案，配置可重读，密钥不回显，聊天本身不挂任务或建单', async (t) => {
    const file = path.join(dir, 'agent.local.json');
    const messages = [{ role: 'user', content: '定时抢场' }];
    assert.deepEqual((await request('agent')).data, { model: null });
    assert.equal((await request('agent', { messages })).status, 400);
    const model = http.createServer((req, res) => {
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer fake-key');
      const { confirm, ...plan } = base;
      const content = JSON.stringify({ ...plan, action: 'release' });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
    model.listen(0, '127.0.0.1');
    await once(model, 'listening');
    t.after(() => { model.close(); fs.unlinkSync(file); });
    const addr = model.address();
    assert.ok(addr && typeof addr === 'object');
    const host = '127.0.0.1:' + addr.port;
    const baseUrl = 'http://' + host + '/v1';
    const settings = { baseUrl, model: 'test', apiKey: 'fake-key' };
    const saved = await request('agent/config', settings);
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.data, { baseUrl, host, model: 'test', hasApiKey: true });
    assert.deepEqual((await request('agent')).data, saved.data);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(read(), settings);
    for (const patch of [
      { baseUrl:'https://example.test/v1', apiKey:'' }, { baseUrl:'http://example.test/v1' },
      { baseUrl:baseUrl + '?key=test' }, { model:' ' }, { apiKey:1 },
    ]) {
      const rejected = await request('agent/config', { ...settings, ...patch });
      assert.equal(rejected.status, 400);
      assert.doesNotMatch(JSON.stringify(rejected.data), /fake-key/);
      assert.deepEqual(read(), settings);
    }
    const changed = await request('agent/config', { baseUrl:baseUrl + '/', model:'edited', apiKey:'' });
    assert.deepEqual(changed.data, { ...saved.data, model:'edited' });
    assert.deepEqual(read(), { ...settings, model:'edited' });
    const reply = await request('agent', { messages, confirm: true, cardPay: true });
    assert.equal(reply.status, 200);
    assert.equal(reply.data.params.mode, 'release');
    assert.doesNotMatch(JSON.stringify(reply.data), /fake-key|confirm|cardPay|mobile/);
    const other = await request('agent/config', { baseUrl:baseUrl + '/other', model:'local', apiKey:'' });
    assert.equal(other.data.hasApiKey, false);
    assert.equal(read().apiKey, '');
    const replaced = await request('agent/config', { ...settings, apiKey:'replacement-key' });
    assert.equal(replaced.data.hasApiKey, true);
    assert.doesNotMatch(JSON.stringify(replaced.data), /replacement-key/);
    assert.equal(read().apiKey, 'replacement-key');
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
  await ctx.test('全局有卡但单次未授权支付，双击提交也只生成一张待付单', async () => {
    writes.length = 0;
    const results = await Promise.all([request('book', base), request('book', base)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200,400]);
    assert.equal(writes.length, 1);
    assert.ok(writes[0].endsWith('order.create'));
  });
});
