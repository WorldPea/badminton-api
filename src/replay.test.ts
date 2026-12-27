import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Scheduler, type SchedulerDeps, type TaskInput } from './scheduler.ts';
import { DEFAULT_CONFIG } from './config.ts';
import { createApi } from './api.ts';
import { MtopClient } from './mtop.ts';
import { ServerClock } from './clock.ts';
import { Replay } from './replay.ts';

const fixtureMobile = '13800000000';
const input = (confirm = false): TaskInput => ({
  date: '2099-12-19', releaseAt: Date.now(), releaseText: '模拟开售',
  mobile: fixtureMobile, accountKey: 'private-account', confirm, maxPrice: 25000, intervalMs: 1, timeoutMs: 1000,
  plan: { courts: ['B3'], windows: [['14:00', '16:00']], courtsNeeded: 1 },
});

const makeDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'replay-test-'));
const cell = { startTime: '14:00', endTime: '16:00', inventory: 1, inSell: 'AVALIABLE_FOR_SALE',
  reserveId: 'private-reserve', commodityId: 'sku', pieceId: 1, price: 25000, originPrice: 25000,
  mergedCells: 1, curUserOrder: null, lock: false, overdue: false };

function setup(dir: string, mode: 'ordered' | 'unknown' | 'empty' | 'probe-fail' = 'ordered') {
  const counts = { bookings: 0, reads: 0, samples: 0 };
  const deps: SchedulerDeps = {
    tasksPath: path.join(dir, 'tasks.json'), replayDir: path.join(dir, 'replays'),
    notify() {}, recordOrder() {},
    getApi: (observe, sample) => {
      const api = createApi(new MtopClient({ c:'private-cookie', xCentreToken:'private-session', altySsoToken:'' }, {
        observe,
        transport: async (url) => {
          const name = new URL(url).searchParams.get('api')!;
          const success = (data: unknown) => ({ status: 200, text: JSON.stringify({
            ret: ['SUCCESS::private-detail'], traceId: 'aaaaaaaa1799999999999private-suffix', data,
          }), setCookies: [] });
          if (name.endsWith('reserve.matrix.price')) {
            if (sample) {
              counts.samples++;
              if (mode === 'probe-fail') throw new Error('private-error');
            } else counts.reads++;
            return success({ records: [
              { name: 'B3', rowList: [{ ...cell, inventory: mode === 'empty' || sample ? 0 : 1 },
                { ...cell, startTime: '18:00', endTime: '19:00' }] },
              { name: 'A1', rowList: [cell] },
            ] });
          }
          if (name.endsWith('trade.order.create')) {
            counts.bookings++;
            if (mode === 'unknown') throw new Error('private-error');
            return success({ order: { orderId:'private-order', status:'UNPAID', price:25000, companyId:1 } });
          }
          if (name.endsWith('user.my.info')) return success({ mobile: fixtureMobile });
          if (name.endsWith('stadium.detail')) return success({});
          throw new Error('unexpected endpoint');
        },
      }));
      return { api, config: DEFAULT_CONFIG, accountKey: async () => 'private-account' };
    },
  };
  return { deps, counts };
}

async function until(f: () => boolean, timeout = 1800) {
  const end = Date.now() + timeout;
  while (!f()) {
    if (Date.now() > end) throw new Error('超时');
    await new Promise(r => setTimeout(r, 10));
  }
}

function files(dir: string, id: string) {
  const base = path.join(dir, 'replays', '2099-12-19-' + id);
  const read = (ext: string) => fs.existsSync(base + ext) ? fs.readFileSync(base + ext, 'utf8') : '';
  return { base, md: () => read('.md'), raw: () => read('.jsonl'),
    events: () => read('.jsonl').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s)) };
}

function assertNoMobile(events: unknown[], report = '') {
  // 浮点计时的小数位可能碰巧包含测试号码。只在检查时去掉该字段的小数，保留整数和所有文本。
  const text = JSON.stringify(events, (key, value) =>
    key === 'elapsedMs' && typeof value === 'number' ? Math.trunc(value) : value);
  assert.ok(!text.includes(fixtureMobile) && !report.includes(fixtureMobile), '复盘中出现了测试手机号');
}

test('计时小数与手机号重合不误报，文本、整数和报告中的手机号仍会被拦截', () => {
  const elapsedMs = 1000.013802 - 1000.000002;
  assert.ok(String(elapsedMs).includes(fixtureMobile));
  assertNoMobile([{ kind: 'request', elapsedMs }]);
  for (const leak of [{ nested: { note: '联系' + fixtureMobile } }, { mobile: Number(fixtureMobile) },
    { elapsedMs: fixtureMobile }, { elapsedMs: Number(fixtureMobile) }]) {
    assert.throws(() => assertNoMobile([leak]), /测试手机号/);
  }
  assert.throws(() => assertNoMobile([], '联系' + fixtureMobile), /测试手机号/);
});

test('恢复等待中的预约启动监控，取消记录留存，不向平台发请求', async () => {
  const dir = makeDir();
  const { deps, counts } = setup(dir);
  const item = { ...input(true), id: 'old', createdAt: Date.now(), status: 'waiting', logs: [],
    releaseAt: Date.now() + 600_000, attempts: 0 };
  fs.writeFileSync(deps.tasksPath!, JSON.stringify([item]));
  const s = new Scheduler(deps);
  const file = files(dir, item.id);
  s.cancel(item.id);
  s.remove(item.id);
  await until(() => file.md().includes('取消'));
  const entries = file.events();
  assert.equal(entries[0].restored, true);
  assert.equal(entries[0].runtime.node, process.version);
  assert.match(file.md(), /任务恢复.*Node v/);
  assert.match(file.md(), /复盘记录已写入/);
  assert.equal(entries.at(-1).kind, 'end');
  assert.equal(counts.reads + counts.samples + counts.bookings, 0);
  assertNoMobile(entries);
  assert.doesNotMatch(file.raw(), /private-/);
  assert.equal(fs.statSync(file.base + '.jsonl').mode & 0o777, 0o600);
  assert.equal(fs.statSync(file.base + '.md').mode & 0o777, 0o600);
});

test('未命中保留每轮耗时，库存去重，最终报告不依赖任务列表', async () => {
  const dir = makeDir();
  const { deps, counts } = setup(dir, 'empty');
  const s = new Scheduler(deps);
  const task = s.create({ ...input(), timeoutMs: 180 });
  const file = files(dir, task.id);
  await until(() => task.status === 'failed' && file.md().includes('无合格场地'));
  const events = file.events();
  const matrices = events.filter(e => e.api === 'reserve.matrix.price');
  assert.ok(matrices.length > 2);
  assert.equal(matrices.length, counts.reads);
  assert.ok(matrices.every(e => Number.isFinite(e.elapsedMs) && e.elapsedMs >= 0));
  assert.equal(matrices[0].cells.length, 1);
  assert.ok(matrices.some(e => e.sameAs && !e.cells));
  assert.equal(counts.samples + counts.bookings, 0);
  assertNoMobile(events);
  assert.doesNotMatch(file.raw(), /private-|A1|18:00/);
});

test('校时保留每个已有样本含失败，不增加校时次数', async () => {
  let calls = 0;
  const clock = new ServerClock(async () => {
    if (++calls === 2) throw new Error('private-error');
    return {status: 200, text: JSON.stringify({data:{ t: String(Date.now()) }}), setCookies: []};
  });
  const samples: any[] = [];
  const result = await clock.calibrate(2, false, e => samples.push(e));
  assert.equal(result.samples, 1);
  assert.equal(calls, 3);
  assert.deepEqual(samples.map(e => e.code), ['SUCCESS','NETWORK_ERROR','SUCCESS']);
  assert.doesNotMatch(JSON.stringify(samples), /private-/);
});

test('系统时间偏慢且在建单期间回拨，复盘仍与调度同钟，网关和订单时间不再校时', async ctx => {
  const dir = makeDir();
  const file = files(dir, 'clock');
  const T = Math.ceil(performance.timeOrigin) + 20000;
  let local = T - 1000;
  let wall = local - 89;
  ctx.mock.method(performance, 'now', () => local - performance.timeOrigin);
  ctx.mock.method(Date, 'now', () => wall);
  const replay = new Replay(path.join(dir, 'replays'), {
    ...input(true), id: 'clock', releaseAt: T, createdAt: wall, status: 'waiting', attempts: 0, logs: [],
    timeoutMs: 120000, intervalMs: 300,
  }, false);
  const clock = new ServerClock(async () => ({
    status: 200, setCookies: [], text: JSON.stringify({ data: { t: T - 1080 } }),
  }));
  const estimate = await clock.calibrate(1, false, replay.observer('calibration'));
  replay.add('calibration', { kind: 'clock', ...estimate });
  local = T + 24;
  wall = local - 89;
  const api = createApi(new MtopClient({ c: '', xCentreToken: '', altySsoToken: '' }, {
    observe: replay.observer('snipe'),
    transport: async url => {
      assert.equal(new URL(url).searchParams.get('t'), String(T - 65));
      local += 3123;
      wall -= 5000;
      return { status: 200, setCookies: [], text: JSON.stringify({
        ret: ['SUCCESS'], traceId: 'abcd1234' + (T - 37), data: { order: { status: 'UNPAID', gmtCreate: T + 3000 } },
      }) };
    },
  }));
  assert.equal(clock.now() - T, -56);
  await api.createOrder({ data: {}, sign: '' });
  assert.equal(clock.now() - T, 3067);
  replay.add('finish', { kind: 'end', outcome: '已建单' });
  ctx.mock.restoreAll();
  await until(() => file.md().includes('已建单'));
  assert.match(file.md(), /-56 \/ -37 \/ \+3067 \| 3123/);
  const events = file.events();
  const [sent, reply] = events.filter(e => e.api === 'trade.order.create');
  assert.equal(sent.sent, reply.sent);
  assert.equal(reply.created, T + 3000);
  assert.equal(events.find(e => e.phase === 'calibration').sent, T - 1000);
  assert.equal(events.at(-1).at, T + 3147);
});

test('成功和建单未知均在任务结束后补两次快照，补采异常不回到交易流程', async ctx => {
  for (const mode of ['ordered','unknown','probe-fail'] as const) {
    await ctx.test(mode, async () => {
      const dir = makeDir();
      const { deps, counts } = setup(dir, mode);
      const s = new Scheduler({ ...deps, sampleDelays: [30,40] });
      const task = s.create({ ...input(true), fast:true });
      const file = files(dir, task.id);
      await until(() => !!task.finishedAt);
      assert.equal(counts.samples, 0);
      const expected = mode === 'probe-fail' ? 1 : 2;
      await until(() => file.events().filter(e => e.phase === 'sample' && e.api === 'reserve.matrix.price').length >= expected);
      await until(() => file.md().includes(mode === 'unknown' ? '建单结果未知' : '已建单'));
      assert.equal(counts.samples, expected);
      assert.equal(counts.bookings, 1);
      assert.equal(counts.reads, 1);
      const events = file.events();
      assert.ok(events.findIndex(e => e.kind === 'end') < events.findIndex(e => e.phase === 'sample'));
      assert.equal(events.filter(e => e.api === 'trade.order.create' && e.kind === 'request').length, 1);
      assert.equal(events.find(e => e.kind === 'choice').court, 'B3');
      assert.equal(task.status, mode === 'unknown' ? 'failed' : 'success');
      assertNoMobile(events, file.md());
      assert.doesNotMatch(file.raw() + file.md(), /private-|traceId/);
    });
  }
});

test('复盘目录不可写不影响建单，不重发也不补采', async () => {
  const dir = makeDir();
  const { deps, counts } = setup(dir);
  fs.writeFileSync(deps.replayDir!, 'not a directory');
  const s = new Scheduler({ ...deps, sampleDelays:[1,2] });
  const task = s.create({ ...input(true), fast:true });
  await until(() => !!task.finishedAt);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(counts.bookings, 1);
  assert.equal(task.status, 'success');
  assert.equal(counts.samples, 0);
  assert.ok(s.view()[0].logs.some(l => /复盘不可用/.test(l.text)));
  assert.doesNotMatch(JSON.stringify(task.logs), /private-order|private-key/);
});

test('与网页和 CLI 同一组场地及上限，调度、任务和复盘都记为 B4 原价 500 元，没有扣卡', async t => {
  const dir = makeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { deps } = setup(dir);
  const courts = ['B7', 'B4'];
  const writes: string[] = [];
  const s = new Scheduler({
    ...deps, sampleDelays: [0, 0],
    getApi: observe => ({
      config: { ...DEFAULT_CONFIG, cardPay: true }, accountKey: async () => 'private-account',
      api: createApi(new MtopClient({ c:'test', xCentreToken:'test', altySsoToken:'' }, {
        observe,
        transport: async url => {
          const name = new URL(url).searchParams.get('api')!.split('.').at(-1)!;
          const success = (data: unknown) => ({ status: 200, setCookies: [], text: JSON.stringify({ ret:['SUCCESS'], data }) });
          if (name === 'price') return success({ records: courts.map(name => ({
            name, rowList: [{ ...cell, startTime:'14:00', endTime:'16:00', inventory: name === 'B4' ? 1 : 0, price:50000 }],
          })) });
          if (name === 'info') return success({});
          writes.push(name);
          return success({ order: { orderId:'private-order-9876', status:'UNPAID', price:50000 } });
        },
      })),
    }),
  });
  const task = s.create({ ...input(true), fast:true, maxPrice:50000, plan:{ windows:[['14:00','16:00']], courts, courtsNeeded:1 } });
  const file = files(dir, task.id);
  await until(() => file.md().includes('已建单'));
  assert.deepEqual(writes, ['create']);
  assert.equal(task.bookedCourt, 'B4');
  assert.match(file.md(), /已建单.*B4 14:00–16:00.*待付款.*¥500/);
  assert.match(file.md(), /原价上限 ¥500，手动付款/);
  assert.doesNotMatch(file.md() + file.raw() + JSON.stringify(task.logs), /private-|13800000000/);
});

test('报告写入失败可与没有交易事件区分，已落盘的原始记录仍可用', async t => {
  const dir = makeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { deps, counts } = setup(dir);
  const s = new Scheduler(deps);
  const task = s.create({ ...input(), releaseAt: Date.now() + 600_000 });
  const file = files(dir, task.id);
  fs.mkdirSync(file.base + '.md.tmp', { recursive: true });
  s.cancel(task.id);
  await until(() => s.view()[0].logs.some(l => l.text.includes('复盘报告不可用')));
  assert.equal(file.events().at(-1).outcome, '已取消');
  assert.equal(file.md(), '');
  assert.equal(counts.bookings + counts.reads + counts.samples, 0);
});

test('重启时隔开意外截断的尾行，恢复事件及待核对结果不丢失', async () => {
  const dir = makeDir();
  const { deps, counts } = setup(dir);
  const item = { ...input(true), id: 'restore', createdAt: Date.now(), status: 'running', logs: [],
    creatingAt: Date.now(), attempts: 1 };
  fs.writeFileSync(deps.tasksPath!, JSON.stringify([item]));
  const file = files(dir, item.id);
  fs.mkdirSync(deps.replayDir!);
  fs.writeFileSync(file.base + '.jsonl', '{"kind":"stage","code":"第一次运行"}\n{"interrupted":');
  new Scheduler(deps);
  await until(() => file.md().includes('建单结果未知'));
  assert.match(file.raw(), /第一次运行/);
  assert.ok(file.raw().split('\n').some(s => s.startsWith('{"kind":"plan"')));
  assert.equal(counts.bookings + counts.reads + counts.samples, 0);
});

test('准点多时段同场两次提交可区分，校时、报价、扣卡和时间线完整且无额外开售前读请求', async ctx => {
  const dir = makeDir();
  const { deps } = setup(dir);
  const T = Date.now() + 300000;
  const calls: string[] = [];
  const now = Date.now();
  ctx.mock.method(Date, 'now', () => now);
  const s = new Scheduler({ ...deps, sampleDelays: [40, 50], keepWarm() {},
    clock: {
      now: () => T, rtt: 14, calibrate: async n => ({ offset: -44, rtt: 14, samples: n }),
      waitUntil: async () => { (Date.now as any).mock.mockImplementation(() => T); return true; },
    },
    getApi: (observe, sample) => {
      const api = createApi(new MtopClient({c:'private-token', xCentreToken:'private-id', altySsoToken:''}, {
        observe,
        transport: async url => {
          const name = new URL(url).searchParams.get('api')!.split('.').at(-1)!;
          calls.push(sample ? 'sample' : name);
          const success = (data: any, ret = 'SUCCESS') => ({ status: 200, setCookies: [],
            text: JSON.stringify({ ret: [ret + '::private-error'], data, traceId: '1234abcd' + (T - 36) + 'private-trace' }) });
          if (name === 'price') return success({records:[{name:'B3',rowList: [
            cell, {...cell, startTime:'10:00',endTime:'12:00', reserveId:'private-reserve-2'}
          ].map(row=>({...row, inSell:sample?'AVALIABLE_FOR_SALE':'NO_AVALIABLE_FOR_SALE'}))}]});
          if (name === 'optimumDiscountCalculate') return success({discountInOrderDetail:{
            originPrice:25000,discountedPrice:22000,discountItems:[{discountType:'CARDS',code:'private-card'}]}});
          if (name === 'create') {
            if (calls.filter(n=>n==='create').length === 1) return success({}, 'FAIL_BIZ_PIECE_INVENTORY_NONE');
            return success({order:{orderId:'private-order',status:'UNPAID',companyId:1,price:25000}});
          }
          if (name === 'startCardPay') return success({status:'PAID',payment:22000});
          return success({});
        }
      }));
      return { api, config: { ...DEFAULT_CONFIG, snipeMarginMs:-40, cardPay:true }, accountKey:async ()=>'private-account' };
    }
  });
  ctx.mock.method(s as any, 'sleepUntil', async () => true);
  const task = s.create({...input(true), releaseAt:T, fast:true, cardPay:true, maxCardPayment:22000,
    allowFullPrice:true, plan:{...input().plan,windows:[['14:00','16:00'],['10:00','12:00']],zoneFirst:true}});
  const file = files(dir, task.id);
  const waitForSamples = async () => {
    for (let i = 0; i < 100; i++) {
      if (file.md().includes('补采收到 2 份')) return;
      await new Promise(r => setTimeout(r, 10));
    }
    assert.fail('期待记录两次独立补采');
  };
  await waitForSamples();
  assert.deepEqual(calls, ['detail','price','optimumDiscountCalculate','optimumDiscountCalculate',
    'create','create','startCardPay','info','sample','sample']);
  const journal = file.events();
  assert.equal(journal.find(e=>e.kind==='candidates').options.length, 2);
  assert.equal(journal.find(e=>e.kind==='aim').marginMs, -40);
  assert.deepEqual(journal.filter(e=>e.kind==='choice').map(e=>e.window[0]), ['14:00','10:00']);
  assert.equal(journal.filter(e=>e.kind==='clock').length, 2);
  assert.equal(journal.filter(e=>e.kind==='request').length, calls.length);
  assert.match(file.md(), /已建单.*B3 10:00–12:00.*已支付.*220/);
  assert.match(file.md(), /B3 14:00–16:00.*-36.*INVENTORY_NONE/);
  assertNoMobile(journal, file.md());
  assert.doesNotMatch(file.raw() + file.md(), /private-/);
});

test('双场任务持久化回退授权和同窗两场，仍过滤含非标准场号的组合', async () => {
  const dir = makeDir();
  const file = files(dir, 'flex');
  const window: [string, string] = ['14:00','16:00'];
  const replay = new Replay(path.join(dir, 'replays'), {
    ...input(true), id:'flex', status:'waiting', createdAt: Date.now(), attempts:0, logs:[],
    timeoutMs:120000, intervalMs:300, cardPay:true, allowFullPrice:true, maxPrice:50000, maxCardPayment:44000,
    plan:{windows:[window], courts:['B7','B4'], courtsNeeded:2, zoneFirst:true, allowSingleFallback:true},
  }, false);
  replay.add('prearm', {kind:'candidates', options:[
    { court:'B7/B4', window, original:50000, quote:44000 },
    { court:'B7/private-card', window, original:50000 },
  ]});
  replay.add('finish', {kind:'end', outcome:'已建单', court:'B7/B4', window, amount:44000, payment:'已支付'});
  await until(() => file.md().includes('已建单'));
  const [saved, candidates] = file.events();
  assert.equal(saved.allowSingleFallback, true);
  assert.equal(saved.maxPrice, 50000);
  assert.equal(saved.maxCardPayment, 44000);
  assert.deepEqual(candidates.options, [{court:'B7/B4',window,original:50000,quote:44000}]);
  assert.match(file.md(), /备单 1 组.*B7\/B4 14:00–16:00/);
  assert.doesNotMatch(file.raw() + file.md(), /private-/);
});

test('原位调整待执行任务后同一份复盘保留历次计划，未开抢的报告立即反映新限额', async () => {
  const dir = makeDir();
  const file = files(dir, 'upgrade');
  const task = {
    ...input(true), id:'upgrade', status:'waiting' as const, createdAt:Date.now(), attempts:0, logs:[],
    timeoutMs:120000, intervalMs:300, cardPay:true, allowFullPrice:true, maxCardPayment:22000,
  };
  const replay = new Replay(path.join(dir,'replays'), task, true);
  await until(() => file.md().includes('¥220'));
  replay.updatePlan({ ...task, maxPrice:50000, maxCardPayment:44000,
    plan:{ ...task.plan, courts:['B7','B4'], zoneFirst:true, courtsNeeded:2, allowSingleFallback:true } });
  await until(() => file.md().includes('¥440'));
  assert.deepEqual(file.events().map(e => [e.kind,e.courtsNeeded,e.maxCardPayment,e.restored]),
    [['plan',1,22000,true],['plan',2,44000,false]]);
  assert.match(file.md(), /监控已启用，等待结果/);
  assert.match(file.md(), /任务恢复.*调整/);
  assert.match(file.md(), /2 块优先.*1 块兜底/);
  assert.match(file.md(), /B7 → B4/);
  assert.doesNotMatch(file.md(), /B3/);
  assertNoMobile(file.events());
  assert.doesNotMatch(file.raw(), /private-/);
});

test('指定组合只保存授权的场号和时段，不能从场地和时间列表拼出新候选', async () => {
  const dir = makeDir();
  const file = files(dir, 'priority');
  const afternoon: [string,string] = ['14:00','18:00'];
  const morning: [string,string] = ['10:00','12:00'];
  const choices = [{window:afternoon,courts:['B7']},{window:morning,courts:['B4','B3']}];
  const replay = new Replay(path.join(dir,'replays'), {
    ...input(true), id:'priority', status:'waiting', createdAt:Date.now(), attempts:0, logs:[],
    timeoutMs:120000, intervalMs:300, cardPay:true, allowFullPrice:true, maxPrice:50000, maxCardPayment:44000,
    plan: { windows:[afternoon,morning], courts:['B7','B4','B3'], courtsNeeded:2, zoneFirst:true,
      choices: [...choices, {window:morning,courts:['B3','private-card']}] },
  },true);
  replay.add('prearm',{kind:'candidates',options:[
    {court:'B7',window:afternoon,original:50000},
    {court:'B4/B3',window:morning,original:50000},
    {court:'B3/B7',window:morning,original:50000},
  ]});
  replay.add('poll',{kind:'request',api:'reserve.matrix.price',sent:1,received:2,code:'SUCCESS',
    cells:['B7','B4','B3'].flatMap(court=>[10,14].map(start=>({court,start:start+':00',end:(start+1)+':00',
      price:12500,inventory:1,open:true,locked:false,own:false})))});
  replay.add('finish',{kind:'end',outcome:'未成交'});
  await until(() => file.md().includes('未成交'));
  const [saved, candidates, data] = file.events();
  assert.deepEqual(saved.choices, choices);
  assert.deepEqual(candidates.options.map((o:any)=>o.court), ['B7','B4/B3']);
  assert.deepEqual(data.cells.map((c:any)=>c.court+'@'+c.start), ['B7@14:00','B4@10:00','B3@10:00']);
  assert.doesNotMatch(file.raw(), /private-/);
});
