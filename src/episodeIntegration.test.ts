import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { WebSession } from './modules.ts';

const web: WebSession = { id:'private-web', active:() => true };
const session = 'episode-integration-001';
const mobile = '13800000000';
const accountKey = createHash('sha256').update(mobile).digest('hex');
const book = { date:'2099-12-19', window:['14:00','16:00'], courts:['B7','B4'], courtsNeeded:1, maxPrice:350, confirm:true, mobile };
const reference = 'private-order-777';
async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'episode-flow-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(import.meta.dirname, path.join(root, 'src'), { recursive:true, filter:f => !f.endsWith('.test.ts') });
  fs.writeFileSync(path.join(root,'package.json'),'{"type":"module"}');
  const load = (file: string) => import(pathToFileURL(path.join(root, 'src', file)).href);
  const config: typeof import('./config.ts') = await load('config.ts');
  const { MtopClient } = await load('mtop.ts');
  const { createBadmintonModule }: typeof import('./modules/badminton/index.ts') = await load('modules/badminton/index.ts');
  config.saveConfig(config.DEFAULT_CONFIG);
  function account(key?: string) {
    config.saveCredentials({ accountKey:key, xCentreToken:'private-token', c:'private-c', altySsoToken:'private-sso' });
  }
  account(accountKey);
  const calls: string[] = [];
  const state = { available:['B4'], status:'UNPAID', refund:'NONE', queryId:reference as string | number | null | undefined };
  t.mock.method(console, 'log', () => {});
  t.mock.method(globalThis, 'fetch', () => assert.fail('不允许访问外部服务'));
  t.mock.method(MtopClient.prototype, 'call', async (name:string) => {
    calls.push(name);
    if (name.endsWith('user.my.info')) return { data:{ mobile } };
    if (name.endsWith('stadium.detail')) return { data:{ name:'合成场馆' } };
    if (name.endsWith('queryDailySummary')) return { data:{ result:[] } };
    if (name.endsWith('matrix.price')) return { data:{ records:book.courts.map(name => ({ name, rowList:[14,15].map(h => ({
      startTime:h + ':00', endTime:h + 1 + ':00', inventory:Number(state.available.includes(name)), inSell:'AVALIABLE_FOR_SALE',
      price:10000, commodityId:'private-sku', pieceId:h, reserveId:'private-slot-' + name + h,
    })) })) } };
    if (name.endsWith('checkSelectedPiece')) return { data:{ canReserve:true, orderPrice:{ originPrice:20000, discountedPrice:20000 } } };
    if (name.endsWith('condition.check')) return { data:{ isPass:true } };
    if (name.endsWith('getTotalDiscountItems')) return { data:{ discountItems:[] } };
    if (name.endsWith('order.create')) return { data:{ order:{ orderId:reference, status:'UNPAID', price:20000 } }, raw:{} };
    if (name.endsWith('queryById')) return { data:{ order:{ orderId:state.queryId, status:state.status, refundStatus:state.refund } } };
    if (name.endsWith('getRefundMoneyByBooking')) return { data:{ result:[{ subOrderId:'s1', refundMoney:10000, refundStatus:'NONE' }] } };
    if (name.endsWith('startRefund')) throw new Error('private-refund');
    if (name.endsWith('order.close')) return { data:{ result:true } };
    throw new Error('非预期场馆调用');
  });
  const mod = createBadmintonModule();
  const runtime = mod.prepare!();
  runtime.start();
  t.after(() => { runtime.stop(); runtime.release(); });
  const route = (method:string, body:object = {}, who = web) =>
    mod.routes![method.split('?')[0]]({ ...body }, new URL('http://localhost/' + method.split(' ')[1]), who) as Promise<any>;
  const header = () => route('GET /api/state');
  let scope = (await header()).agentScope;
  const refresh = async () => { scope = (await header()).agentScope; };
  const action = (body:object, who = web) => route('POST /api/agent/episodes', { session,scope,...body }, who);
  const view = () => action({action:'view'});
  const enable = async () => action({action:'enable',confirmed:true,version:(await view()).version});
  const order = () => route('GET /api/order?id=' + reference);
  const say = (content:string) => mod.reply([{ role:'user', content }], session, {
    signal:new AbortController().signal, webSession:web, agentScope:scope,
  }) as Promise<any>;
  return { config, file:path.join(config.DATA_DIR,'episodes.local.json'), action, view, enable, route, order, calls, state, say, account, refresh };
}

test('从即时建单到查单纠正和跨会话参考，历史只试算，不用原金额或自动替补', async t => {
  const f = await fixture(t);
  assert.equal((await f.view()).enabled, false);
  assert.equal(fs.existsSync(f.file), false);
  const on = await f.enable();
  assert.equal(on.enabled, true);
  assert.deepEqual(on.items, []);
  await f.route('POST /api/book', book);
  await tick();
  assert.equal(f.calls.filter(n => n.endsWith('order.create')).length, 1);
  const count = f.calls.length;
  const pending = await f.say('上次周六订到了什么场？');
  assert.equal(pending.action, 'episodes');
  const entry = pending.data.items[0];
  assert.deepEqual(entry.actual, { window:book.window, courts:['B4'] });
  assert.match(entry.status, /待付款/);
  assert.equal(entry.reusable, false);
  assert.doesNotMatch(JSON.stringify(pending), /private-|accountKey|orderId|350|20000|fast|cardPay|confirm|profile|generation/);
  const use = { action:'reuse', version:pending.data.version, id:entry.id, date:'2099-12-26', confirmed:true };
  await assert.rejects(f.action(use));
  assert.equal(f.calls.length, count);
  f.state.status = 'PAID';
  f.state.queryId = 'different-order';
  await assert.rejects(f.order(), /不符/);
  await tick();
  assert.equal((await f.view()).items[0].reusable, false);
  f.state.queryId = reference;
  await f.order();
  await tick();
  const history = await f.say('下周六按上次订到的场地再查一下');
  assert.equal(history.action, 'episodes');
  assert.equal(history.data.items[0].reusable, true);
  assert.equal(history.data.selected, entry.id);
  const version = history.data.version;
  const before = f.calls.length;
  await assert.rejects(f.action({ ...use, version, session:'other-conversation-0001' }));
  await assert.rejects(f.action({ ...use, version }, { ...web, id:'other-login' }));
  assert.equal(f.calls.length, before);
  f.state.available = ['B7'];
  const result = await f.action({ ...use, version });
  assert.equal(result.action, 'preview');
  assert.deepEqual(result.params, { date:use.date, window:book.window, courts:['B4'], courtsNeeded:1 });
  assert.equal(result.inventory.status, 'insufficient');
  assert.deepEqual(result.inventory.selected, []);
  await assert.rejects(f.action({ ...use, version }));
  assert.equal(f.calls.length, before + 1);
  assert.ok(f.calls.at(-1)!.endsWith('matrix.price'));
  assert.equal((await f.view()).items.length, 1);
  f.state.refund = 'FULLY';
  await f.order();
  await tick();
  const closed = (await f.view()).items[0];
  assert.equal(closed.reusable, false);
  assert.match(closed.status, /退款/);
  assert.equal(f.calls.filter(n => n.endsWith('order.create')).length, 1);
});

test('从新对话直接混说参考和排除，随后点选也不能复活被排除的实订', async t => {
  const f = await fixture(t);
  await f.enable();
  await f.route('POST /api/book', book);
  await tick();
  f.state.status = 'PAID';
  await f.order();
  await tick();
  const count = f.calls.length;
  const reply = await f.say('按上次订到的来，这次排除B4');
  assert.equal(reply.action, 'ask');
  assert.match(reply.summary, /排除 B4/);
  const view = await f.view();
  const result = await f.action({ action:'reuse',date:'2099-12-26',version:view.version,id:view.items[0].id,confirmed:true });
  assert.equal(result.action,'ask');
  assert.match(result.text,/排除/);
  assert.equal(f.calls.length, count);
});

test('网页取消和退款在提交时重新核对完整订单号，串单不查可退金额、不写入、不解除防重', async t => {
  const f = await fixture(t);
  await f.enable();
  await f.route('POST /api/book', book);
  await tick();
  const saved = () => [f.file, path.join(f.config.DATA_DIR, 'tasks.json')].map(name => fs.readFileSync(name, 'utf8'));
  const cancel = (request: object) => f.route('POST /api/cancel', request);
  const refund = { action:'refund', subOrderIds:['s1'], refundMoney:10000 };
  for (const action of [{}, { action:'close' }, refund]) {
    f.state.status = action === refund ? 'PAID' : 'UNPAID';
    f.state.queryId = reference;
    await f.route('GET /api/refund/preview?id=' + reference);
    await tick();
    const before = saved();
    for (const returned of ['private-other-777', reference + ' ', undefined, null, '', 1234]) {
      const orderId = typeof returned === 'number' ? '1234' : reference;
      f.state.queryId = returned;
      const start = f.calls.length;
      await assert.rejects(cancel({ orderId, ...action }), (error: Error) => {
        assert.match(error.message, /订单号.*核对/);
        assert.doesNotMatch(error.message, /private-|1234/);
        return true;
      });
      assert.deepEqual(f.calls.slice(start).map(n => n.split('.').at(-1)), ['queryById']);
    }
    await tick();
    assert.deepEqual(saved(), before);
  }
  await assert.rejects(f.route('POST /api/book', book), /已有/);
  assert.equal(f.calls.filter(n => n.endsWith('order.create')).length, 1);
});

test('空白订单号在网页查单、预览、取消及退款时均不向场馆发请求', async t => {
  const f = await fixture(t);
  const start = f.calls.length;
  for (const route of ['order','refund/preview']) await assert.rejects(f.route('GET /api/' + route + '?id=%20%20'), /orderId|订单号/);
  for (const action of [{}, { action:'close' }, { action:'refund', subOrderIds:['s1'], refundMoney:10000 }])
    await assert.rejects(f.route('POST /api/cancel', { orderId:'  ', ...action }), /orderId|订单号/);
  assert.equal(f.calls.length, start);
});

test('金额不符不申请，退款回执丢失立即停用原经历，查单后按证据纠正且不重试', async t => {
  const f = await fixture(t);
  await f.enable();
  await f.route('POST /api/book', book);
  await tick();
  f.state.status = 'PAID';
  await f.order();
  await tick();
  const before = await f.view();
  assert.equal(before.items[0].reusable, true);
  const refund = (refundMoney:number) => f.route('POST /api/cancel', { orderId:reference, action:'refund', subOrderIds:['s1'], refundMoney });
  const submitted = () => f.calls.filter(n => n.endsWith('startRefund')).length;
  await assert.rejects(refund(9999), /未申请/);
  await tick();
  assert.equal(submitted(), 0);
  assert.equal((await f.view()).items[0].reusable, true);
  await assert.rejects(refund(10000), /没有确认全部受理/);
  await tick();
  await f.order();
  await tick();
  const result = await f.say('上次订单退款了吗？');
  assert.equal(result.action,'episodes');
  assert.match(result.data.message, /退款状态待核对.*勿重复申请/);
  assert.equal(result.data.items[0].pending, true);
  assert.equal(result.data.items[0].reusable, false);
  assert.doesNotMatch(JSON.stringify(result), /private-|refundMoney|subOrderId/);
  f.state.refund = 'FULLY';
  await f.order();
  await tick();
  const item = (await f.view()).items[0];
  assert.match(item.status, /已全额退款/);
  assert.equal(item.pending, false);
  assert.equal(item.reusable, false);
  assert.equal(submitted(), 1);
});

test('关闭未付订单后按回执更新已有经历，不再显示待付款', async t => {
  const f = await fixture(t);
  await f.enable();
  await f.route('POST /api/book', book);
  await tick();
  await f.route('POST /api/cancel', { orderId:reference, action:'close' });
  await tick();
  const item = (await f.view()).items[0];
  assert.match(item.status, /已关闭/);
  assert.equal(item.reusable, false);
  assert.equal(item.evidence,'关单回执');
});

test('未启用时的旧单不回填，未成交或探路不当成实订。停用、清空和遗忘不碰任务、订单和防重', async t => {
  const f = await fixture(t);
  await f.route('POST /api/book', book);
  await tick();
  assert.equal(fs.existsSync(f.file), false);
  await f.enable();
  f.state.status = 'PAID';
  await f.order();
  await tick();
  assert.deepEqual((await f.view()).items, []);
  f.state.available = [];
  await assert.rejects(f.route('POST /api/book', { ...book, date:'2099-12-20' }), /凑够/);
  await tick();
  const last = await f.say('上次为什么没抢到？');
  assert.match(last.data.message, /没有凑齐/);
  const task = await f.route('POST /api/task', { ...book, date:'2099-12-26', mode:'release', daysBefore:2, at:'07:00:00', confirm:false });
  assert.ok(!('episode' in task.task));
  assert.doesNotMatch(JSON.stringify(await f.route('GET /api/tasks')), /generation|profile|episode/);
  await f.route('POST /api/task/cancel', { id:task.task.id });
  await tick();
  const read = () => ['tasks.json','orders.jsonl'].map(name => fs.readFileSync(path.join(f.config.DATA_DIR,name),'utf8'));
  const before = read();
  const view = await f.view();
  assert.equal(view.items.length, 2);
  assert.match(view.items[0].status, /取消/);
  const after = await f.action({action:'forget', id:view.items[0].id, version:view.version, confirmed:true});
  assert.equal(after.items.length, 1);
  const empty = await f.action({action:'clear', version:after.version, confirmed:true});
  assert.equal(empty.items.length, 0);
  const disabled = await f.action({action:'disable', version:empty.version, confirmed:true});
  assert.equal(disabled.enabled, false);
  assert.deepEqual(read(), before);
  f.state.available = ['B4'];
  await assert.rejects(f.route('POST /api/book', book), /已有/);
  assert.equal(f.calls.filter(n => n.endsWith('order.create')).length, 1);
});

test('换号、换馆、换项目、网页过期和伪造选项都不能取出原范围记录', async t => {
  const f = await fixture(t);
  await f.enable();
  await f.route('POST /api/book', book);
  await tick();
  const original = await f.view();
  const cfg = f.config.loadConfig();
  for (const key of ['stadiumId','propertyValueId'] as const) {
    f.config.saveConfig({ ...cfg, [key]: cfg[key] + 1 });
    await assert.rejects(f.view(), /失效/);
    await f.refresh();
    assert.deepEqual((await f.view()).items, []);
  }
  f.config.saveConfig(cfg);
  f.account('private-b');
  await f.refresh();
  assert.deepEqual((await f.view()).items, []);
  f.account(undefined);
  await f.refresh();
  await assert.rejects(f.view(), /账号/);
  f.account(accountKey);
  await f.refresh();
  assert.deepEqual((await f.view()).items, original.items);
  await assert.rejects(f.action({action:'view'}, { ...web, active:() => false }), /失效/);
  for (const extra of [{ cardPay:true }, { mobile }, { profile:'fake' }, { orderId:reference }, { version:'private' }])
    await assert.rejects(f.action({action:'view', ...extra}));
});
