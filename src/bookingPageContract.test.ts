import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

test('网页助手经真实对话和建单路由提交，只复查命中场地，金额只换算一次且不继承扣卡', { timeout: 10000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'booking-page-'));
  const src = path.join(root, 'src');
  fs.cpSync(import.meta.dirname, src, { recursive: true, filter: f => !f.endsWith('.test.ts') });
  fs.cpSync(path.resolve(import.meta.dirname, '../public'), path.join(root, 'public'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(root, 'agent.local.json'), JSON.stringify({
    baseUrl: 'https://model.invalid', model: 'mock', apiKey: 'mock',
  }));
  const load = (file: string) => import(pathToFileURL(path.join(src, file)).href);
  const config = await load('config.ts');
  config.saveConfig({ ...config.DEFAULT_CONFIG, cardPay: true, contactMobile: '13800000000', maxPrice: 50000 });
  config.saveCredentials({ xCentreToken: 'test', c: 'test' });
  const plan = { date: '2099-12-19', window: ['14:00', '16:00'], courts: ['B7', 'B4'], courtsNeeded: 1, maxPrice: 500 };
  const venueWrites: string[] = [];
  let reads = 0;
  let created: Record<string, unknown> | undefined;
  const { MtopClient } = await load('mtop.ts');
  t.mock.method(MtopClient.prototype, 'call', async (name: string, _version: string, body: Record<string, unknown>) => {
    if (name.endsWith('stadium.detail')) return { data: { name: '合成场馆' } };
    if (name.endsWith('queryDailySummary')) return { data: { result: [{ dailySummaryList: [{ date: Date.parse(plan.date) }] }] } };
    if (name.endsWith('user.my.info')) return { data: { mobile: '13800000000' } };
    if (name.endsWith('matrix.price')) {
      reads++;
      // B7 在确认时重新可订，提交仍须锁定首次命中的 B4。
      return { data: { records: plan.courts.map(name => ({ name, rowList: [{
        startTime: '14:00', endTime: '16:00', inventory: name === 'B7' && reads === 1 ? 0 : 1,
        inSell: 'AVALIABLE_FOR_SALE', price: 50000, commodityId: 'sku', pieceId: 1, reserveId: 'slot-' + name,
      }] })) } };
    }
    if (name.endsWith('checkSelectedPiece')) return { data: { canReserve: true, orderPrice: { originPrice: 50000, discountedPrice: 50000 } } };
    if (name.endsWith('condition.check')) return { data: { isPass: true } };
    if (name.endsWith('getTotalDiscountItems')) return { data: { discountItems: [] } };
    venueWrites.push(name);
    if (!name.endsWith('order.create')) throw new Error('非预期场馆调用');
    created = body;
    return { data: { order: { orderId: 'mock', status: 'UNPAID', price: 50000 } }, raw: {} };
  });

  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    assert.equal(String(url), 'https://model.invalid/chat/completions');
    const args = { ...plan, operation: 'new', mode: 'book', bookText: '帮我订场' };
    const tool = { id: 'mock', type: 'function', function: { name: 'planBooking', arguments: JSON.stringify(args) } };
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [tool] } }] });
  });
  let server!: http.Server;
  const listen: (port: number, host: string) => http.Server = http.Server.prototype.listen;
  const intercept = t.mock.method(http.Server.prototype, 'listen', function (this: http.Server) {
    server = this;
    return listen.call(this, 0, '127.0.0.1');
  });
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(console, 'log', t.diagnostic.bind(t));
  await load('server.ts');
  intercept.mock.restore();
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = 'http://127.0.0.1:' + addr.port;
  const submissions: Record<string, unknown>[] = [];
  const ready = Promise.withResolvers<void>();
  let approved = false;
  const page = vm.createContext({
    document: { addEventListener() {}, querySelectorAll: () => [], createElement: () => ({}) },
    setInterval() {}, setTimeout() {}, clearTimeout() {}, clearInterval() {},
    Response, AbortController, TextDecoder, crypto: { randomUUID: () => 'sample-session-0001' },
    confirm: () => approved,
    initialized: () => ready.resolve(),
    fetch: async (url: string, options?: RequestInit) => {
      if (url === '/api/book') submissions.push(JSON.parse(String(options?.body)));
      assert.ok(url.startsWith('/api/'));
      return localFetch(origin + url, options);
    },
  });
  const run = (source: string) => vm.runInContext(source, page);
  run(`const fields = new Map();
    document.getElementById = id => {
      if (!fields.has(id)) fields.set(id, {
        checked: false, value: '', classList: {add(){}, remove(){}, toggle(){}},
        addEventListener(){}, setAttribute(){}, querySelectorAll(){return []},
        appendChild(){}, focus(){}, reset(){},
      });
      return fields.get(id);
    };`);
  const html = await (await localFetch(origin + '/')).text();
  for (const [, script] of html.matchAll(/<script src="(\/[^"]+)"/g)) {
    const response = await localFetch(origin + script);
    assert.equal(response.status, 200, script);
    run(await response.text());
    if (script === '/app.js') {
      // 首次 /api/state 仍走真实路由，只跳过与本次会话无关的三个后台刷新。
      run('loadMatrix = initialized; loadTasks = loadOrders = async () => {};');
    }
  }
  await ready.promise;
  await run(`$('card-pay').checked = true;
    $('agent-input').value = '2099-12-19 14 到 16 点，按 B7、B4 要一块，原价上限 500 元，帮我订场';
    $('agent-compose').onsubmit({preventDefault(){}})`);
  assert.match(run("$('agent-summary').textContent"), /仅订 B4.*¥500/);
  assert.equal(reads, 1);
  assert.equal(submissions.length, 0);
  assert.equal(venueWrites.length, 0);
  await run("$('agent-max').value = '500.01'; $('agent-run').onclick()");
  assert.match(run("$('agent-error').textContent"), /原价上限/);
  await run("$('agent-max').value = '500'; $('agent-run').onclick()");
  assert.equal(submissions.length, 0, '拒绝确认不得提交');
  approved = true;
  await run("$('agent-run').onclick()");
  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0].courts, ['B4']);
  assert.equal(submissions[0].maxPrice, 500);
  assert.equal(submissions[0].cardPay, false);
  assert.equal(reads, 2);
  assert.equal(venueWrites.length, 1);
  assert.equal(created?.totalAmount, 50000);
  assert.deepEqual(JSON.parse(String(created?.businessInfo)).reserveIds, ['slot-B4']);
  const [saved] = JSON.parse(fs.readFileSync(path.join(root, 'data/tasks.json'), 'utf8'));
  assert.equal(saved.maxPrice, 50000);
  assert.equal(saved.cardPay, false);
  assert.equal(saved.bookedCourt, 'B4');
});
