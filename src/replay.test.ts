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

const input = (confirm = false): TaskInput => ({
  date: '2099-12-19', releaseAt: Date.now(), releaseText: '模拟开售',
  mobile: '13800000000', accountKey: 'private-account', confirm, maxPrice: 25000, intervalMs: 1, timeoutMs: 1000,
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
          if (name.endsWith('user.my.info')) return success({ mobile: '13800000000' });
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
  assert.equal(entries.at(-1).kind, 'end');
  assert.equal(counts.reads + counts.samples + counts.bookings, 0);
  assert.doesNotMatch(file.raw(), /13800000000|private-/);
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
  const matrices = file.events().filter(e => e.api === 'reserve.matrix.price');
  assert.ok(matrices.length > 2);
  assert.equal(matrices.length, counts.reads);
  assert.equal(matrices[0].cells.length, 1);
  assert.ok(matrices.some(e => e.sameAs && !e.cells));
  assert.equal(counts.samples + counts.bookings, 0);
  assert.doesNotMatch(file.raw(), /13800000000|private-|A1|18:00/);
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
      assert.doesNotMatch(file.raw() + file.md(), /private-|13800000000|traceId/);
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
  assert.doesNotMatch(file.raw()+file.md(), /private-|13800000000/);
});
