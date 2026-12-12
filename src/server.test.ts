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
  ctx.mock.method(MtopClient.prototype, 'call', async (name: string) => {
    if (name.endsWith('user.my.info')) return { data: { mobile: '13800000000' } };
    if (name.endsWith('reserve.matrix.price')) return { data: { records: [
      { name: 'B3', rowList: [{ startTime: '14:00', endTime: '16:00', inventory: 1, price: 25000,
        commodityId: 'test', pieceId: 1, reserveId: 'test', inSell: 'AVALIABLE_FOR_SALE' }] },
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
  const weekend = { ...base, window: undefined, windows: [['14:00','16:00'],['10:00','12:00'],['12:00','14:00'],['16:00','18:00']],
    zoneFirst: true, fast: true, cardPay: true, maxCardPayment: 220, allowFullPrice: false };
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
  await ctx.test('全局有卡但单次未授权支付，双击提交也只生成一张待付单', async () => {
    writes.length = 0;
    const results = await Promise.all([request('book', base), request('book', base)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200,400]);
    assert.equal(writes.length, 1);
    assert.ok(writes[0].endsWith('order.create'));
  });
});
