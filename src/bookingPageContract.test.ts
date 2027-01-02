import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
  config.saveCredentials({ xCentreToken: 'test', c: 'test', accountKey: createHash('sha256').update('13800000000').digest('hex') });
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
  const modelBodies: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(String(url), 'https://model.invalid/chat/completions');
    modelBodies.push(String(init.body));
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
        appendChild(){}, focus(){}, reset(){}, showModal(){ this.open = true; }, close(){ this.open = false; },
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
  await run("$('agent-manage-pref').onclick()");
  assert.equal(run("$('pref-panel').open"), true);
  await run(`$('pref-courts').value = 'B3、A2';
    $('pref-count').value = '2';
    $('pref-edit').oninput();
    $('pref-preview').onclick()`);
  const file = path.join(root, 'data/preferences.local.json');
  assert.equal(fs.existsSync(file), false);
  assert.match(run("$('pref-new-courts').textContent"), /B3.*A2/);
  await run("$('pref-save').onclick()");
  assert.equal(run("$('agent-pref').hidden"), false);
  assert.equal(fs.existsSync(file), true);
  run("$('pref-close').onclick(); $('agent-pref').onclick()");
  assert.match(run("$('agent-input').value"), /按老规矩/);
  assert.doesNotMatch(run("$('agent-input').value"), /订|扣卡|捡漏|极速/);
  assert.equal(modelBodies.length, 0);
  assert.equal(reads, 0);
  await run(`$('card-pay').checked = true;
    $('agent-input').value = '2099-12-19 14 到 16 点，按 B7、B4 要一块，原价上限 500 元，帮我订场';
    $('agent-compose').onsubmit({preventDefault(){}})`);
  assert.match(run("$('agent-summary').textContent"), /仅订 B4.*¥500/);
  assert.equal(reads, 1);
  assert.equal(submissions.length, 0);
  assert.equal(venueWrites.length, 0);
  const original = fs.readFileSync(file, 'utf8');
  await run(`$('agent-pay').checked = true;
    $('agent-limit').value = '220';
    $('agent-input').value = '以后周末默认下午两点到四点';
    $('agent-compose').onsubmit({preventDefault(){}})`);
  assert.equal(run("$('pref-panel').open"), true);
  assert.equal(run("$('pref-new-weekend').textContent"), '14:00–16:00');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  await run("$('pref-save').onclick()");
  assert.match(fs.readFileSync(file, 'utf8'), /14:00/);
  run("$('pref-close').onclick()");
  assert.equal(run("$('agent-card').hidden"), false);
  assert.equal(run("$('agent-pay').checked"), false);
  assert.equal(run("$('agent-limit').value"), '');
  assert.equal(modelBodies.length, 1);
  assert.doesNotMatch(modelBodies[0], /B3、A2|以后周末|proposalId|private-/);
  assert.equal(reads, 1);
  assert.equal(submissions.length, 0);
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
  assert.ok((submissions[0].agentDraft as any)?.revision);
  const repeated = await localFetch(origin + '/api/book', { method: 'POST', body: JSON.stringify(submissions[0]) });
  assert.equal(repeated.status, 400);
  assert.match((await repeated.json()).error, /失效/);
  assert.equal(reads, 2);
  assert.equal(venueWrites.length, 1);
  assert.equal(created?.totalAmount, 50000);
  assert.deepEqual(JSON.parse(String(created?.businessInfo)).reserveIds, ['slot-B4']);
  const [saved] = JSON.parse(fs.readFileSync(path.join(root, 'data/tasks.json'), 'utf8'));
  assert.equal(saved.maxPrice, 50000);
  assert.equal(saved.cardPay, false);
  assert.equal(saved.bookedCourt, 'B4');
  assert.equal(saved.agentDraft, undefined);
});
