import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Api, MatrixCourt } from './api.ts';
import type { AppConfig } from './config.ts';
import { LoginExpiredError, MtopError } from './mtop.ts';
import { Replay } from './replay.ts';
import { Scheduler, type SchedulerDeps, type Task, type TaskInput } from './scheduler.ts';
import { select } from './select.ts';

const T = Date.parse('2030-01-01T07:00:00+08:00');
const config: AppConfig = {
  stadiumId: 1, propertyValueId: 2, contactMobile: '',
  plan: { windows: [['10:00', '11:00']], courts: ['B7'], courtsNeeded: 1 },
  release: { daysBefore: 2, time: '07:00:00', tzOffset: '+08:00' },
  pollIntervalMs: 300, maxPrice: 10000, cardPay: true, snipeMarginMs: -40,
};
const records: MatrixCourt[] = [{
  name: 'B7', capacity: 6,
  rowList: [{
    startTime: '10:00', endTime: '11:00', inventory: 1, price: 8000, originPrice: 8000, pieceId: 1,
    reserveId: 'B7-10', commodityId: 'sku', mergedCells: 2, inSell: 'AVALIABLE_FOR_SALE',
    lock: false, overdue: false, curUserOrder: null,
  }],
}];
const order = { orderId: 'mock', price: 8000, payment: 0, status: 'UNPAID', companyId: 1 };
const request: TaskInput = {
  date: '2030-01-03', plan: config.plan, mobile: '', releaseAt: T, releaseText: '测试开售',
  confirm: true, accountKey: 'same', maxPrice: 10000,
};

function legacy(id: string, extra: Partial<Task> = {}): Task {
  return {
    ...request, id, createdAt: T - 600_000, status: 'waiting', timeoutMs: 10_000,
    attempts: 0, intervalMs: 300, logs: [], ...extra,
  };
}

/** 只观察外部调用和落盘快照，不替换调度器内部的等待或执行方法。 */
function fixture(t: TestContext, now = T) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-contract-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tasksPath = path.join(dir, 'tasks.json');
  const saved = (): Task[] => JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
  const writes: Task[][] = [];
  const rename = fs.renameSync;
  const replace = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    assert.equal(from, tasksPath + '.tmp');
    assert.equal(to, tasksPath);
    rename(from, to);
    writes.push(saved());
  });
  const calls: [string, number][] = [];
  const notices: string[] = [];
  const events: string[] = [];
  const orders: Record<string, unknown>[] = [];
  const mark = (name: string) => calls.push([name, Date.now() - T]);
  const methods: Partial<Record<keyof Api, () => unknown>> = {
    stadiumDetail: () => ({}), myInfo: () => ({}), matrixPrice: () => ({ records }),
    checkSelectedPiece: () => ({ canReserve: true, orderPrice: { originPrice: 8000, discountedPrice: 8000 } }),
    conditionCheck: () => ({ isPass: true }), totalDiscountItems: () => ({}),
    optimumDiscount: () => ({ originPrice: 8000, discountedPrice: 7000, discountItems: [{ discountType: 'CARDS', code: 'fake' }] }),
    createOrder: () => ({ order }), startCardPay: () => ({ status: 'PAID', payment: 7000 }),
  };
  const api = new Proxy({} as Api, {
    get: (_, name: string) => async () => {
      mark(name);
      const fn = methods[name as keyof Api];
      assert.ok(fn, name);
      return fn();
    },
  });
  const deps: SchedulerDeps = {
    tasksPath, notify: title => notices.push(title), onEvent: text => events.push(text),
    recordOrder: value => orders.push(value), watchSlowIntervalMs: 0,
    getApi: () => ({
      api, config, accountKey: async () => 'same',
      readInventory: async () => { mark('复核库存'); return { records }; },
    }),
    clock: {
      now: () => Date.now(), rtt: 34,
      calibrate: async (n, merge) => {
        mark(`校时 ${n} ${merge}`);
        return { offset: 0, rtt: 34, samples: n };
      },
      waitUntil: async (target, alive) => {
        mark(`等首发 ${target - T}`);
        await new Promise(resolve => setTimeout(resolve, target - Date.now()));
        return alive!();
      },
    },
    keepWarm: until => mark(`保活至 ${until - T}`),
  };
  async function at(offset: number) {
    const ms = T + offset - Date.now();
    assert.ok(ms >= 0);
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  }
  return { deps, api, methods, calls, notices, events, orders, at, tasksPath, saved, writes, replace };
}

test('恢复按优先级处理，历史任务不动，未过期的捡漏与普通任务各启动一次', async t => {
  const f = fixture(t, T - 2000);
  const history = legacy('history', { status: 'success', orderId: 'old' });
  fs.writeFileSync(f.tasksPath, JSON.stringify([
    legacy('placed', { status: 'running', orderId: 'mock', creatingAt: T - 3000 }),
    legacy('creating', { creatingAt: T - 3000, accountKey: undefined }),
    legacy('unbound', { accountKey: undefined, mode: 'watch', until: T - 2000 }),
    legacy('expired', { mode: 'watch', until: T - 2000 }),
    legacy('missed', { releaseAt: T - 12000 }),
    legacy('deadline', { deadlineAt: T - 2000 }),
    legacy('watch', { status: 'running', mode: 'watch', loginPaused: true, until: T + 1, releaseAt: T - 5000, confirm: false }),
    legacy('waiting', { confirm: false, accountKey: undefined }),
    history,
  ]));
  const s = new Scheduler(f.deps);
  const task = (id: string) => s.list().find(task => task.id === id)!;
  assert.equal(task('placed').status, 'success');
  assert.equal(task('placed').paymentUnknown, true);
  for (const [id, reason] of [
    ['creating', /建单结果未知/], ['unbound', /未绑定账号/], ['expired', /错过了捡漏截止/],
    ['missed', /错过了开抢窗口/], ['deadline', /错过了开抢窗口/],
  ] as const) {
    assert.equal(task(id).status, 'failed');
    assert.match(task(id).message!, reason);
  }
  assert.equal(task('watch').loginPaused, false);
  assert.equal(task('watch').until, T + 1);
  assert.equal(task('waiting').status, 'waiting');
  await f.at(-2000);
  await f.at(-1500);
  await f.at(10000);
  assert.deepEqual(f.calls, [['matrixPrice', -2000], ['matrixPrice', -1500]]);
  assert.deepEqual(f.notices, ['已建单，支付待核对', '建单结果未知', '请重新确认订场账号']);
  assert.deepEqual(task('history'), history);
  for (const id of ['watch', 'waiting']) {
    assert.equal(task(id).status, 'success');
    assert.equal(task(id).attempts, 1);
    assert.equal(task(id).logs.filter(l => /^(开抢|开始捡漏)$/.test(l.text)).length, 1);
  }
  assert.deepEqual(f.saved(), JSON.parse(JSON.stringify(s.list())));
});

test('旧格式缺省字段和未知字段原样保留，历史记录重写与再次加载不改变字段顺序', t => {
  const f = fixture(t);
  const extra = { nested: [null, { value: '保留' }] };
  const history = { ...legacy('old', { status: 'failed', finishedAt: T - 1 }), extra };
  const waiting = { extra, ...legacy('waiting', { createdAt: T - 1, releaseAt: T + 5000, confirm: false }) };
  fs.writeFileSync(f.tasksPath, JSON.stringify([history, waiting]));
  const s = new Scheduler(f.deps);
  s.cancel('waiting');
  const expected = JSON.stringify([{
    ...waiting, status: 'cancelled', logs: [
      { at: T, text: '等待开售 测试开售（5s）' }, { at: T, text: '已手动取消' },
    ], finishedAt: T,
  }, history], null, 2) + '\n';
  // 等待中的旧任务在恢复时沿用普通开售日志。
  assert.equal(fs.readFileSync(f.tasksPath, 'utf8'), expected);
  assert.equal(JSON.stringify(new Scheduler(f.deps).list(), null, 2) + '\n', expected);
});

test('恢复旧任务时未知交易优先于缺省的授权字段，异常时限和即时任务不重放', async t => {
  const f = fixture(t, T - 5000);
  fs.writeFileSync(f.tasksPath, JSON.stringify([
    legacy('payment', { status: 'running', paymentUnknown: true, confirm: undefined }),
    legacy('unknown', { status: 'running', message: '建单结果未知', date: '2030-01-04' }),
    legacy('cli', { immediate: true, date: '2030-01-05' }),
    legacy('bad-time', { timeoutMs: undefined, date: '2030-01-06' }),
  ]));
  const s = new Scheduler(f.deps);
  assert.ok(s.list().every(task => task.status === 'failed'));
  assert.throws(() => s.create(request), /已有/);
  await f.at(0);
  assert.deepEqual(f.calls, []);
});

test('取消保存未确认时退出必须保留执行标记，重试已落盘才可释放', t => {
  const f = fixture(t);
  const s = new Scheduler(f.deps);
  const task = s.create({ ...request, releaseAt: T + 10000 });
  f.replace.mock.mockImplementationOnce(() => { throw new Error('替换失败'); });
  assert.throws(() => s.cancel(task.id), /取消未确认/);
  assert.equal(s.canRelease(), false);
  s.cancel(task.id);
  assert.equal(s.canRelease(), true);
});

test('提前五分钟预检明确过期后不反复联网，换入新会话才继续验证', async t => {
  const f = fixture(t, T - 310_000);
  let version = 1;
  const original = f.deps.getApi;
  f.deps.getApi = () => {
    const atStart = version;
    return { ...original(), loginChanged: () => version !== atStart };
  };
  f.methods.stadiumDetail = () => {
    if (version === 1) throw new LoginExpiredError('test', ['SESSION_EXPIRED']);
    return {};
  };
  const s = new Scheduler(f.deps);
  const task = s.create({ ...request, confirm: false });
  for (const at of [-300000, -270000, -240000]) await f.at(at);
  assert.deepEqual(f.calls, [['stadiumDetail', -300000]]);
  version++;
  await f.at(-210000);
  assert.deepEqual(f.calls, [['stadiumDetail', -300000], ['stadiumDetail', -210000]]);
  assert.deepEqual(f.notices, ['抢场预检失败']);
  s.cancel(task.id);
});

test('普通任务预检、重试、预热、开抢时刻，预检连续失败只通知一次', async t => {
  const f = fixture(t, T - 310_000);
  let probes = 0;
  f.methods.stadiumDetail = () => {
    if (++probes <= 2) throw new LoginExpiredError('test', ['SESSION_EXPIRED']);
    return {};
  };
  const task = new Scheduler(f.deps).create({ ...request, confirm: false });
  for (const offset of [-300000, -270000, -240000, -5000, -1500]) {
    await f.at(offset - 2);
    assert.ok(f.calls.every(([, at]) => at < offset - 2));
    await f.at(offset);
  }
  assert.deepEqual(f.calls, [
    ['stadiumDetail', -300000], ['stadiumDetail', -270000], ['stadiumDetail', -240000],
    ['stadiumDetail', -5000], ['matrixPrice', -1500],
  ]);
  assert.equal(task.startedAt, T - 1500);
  assert.equal(task.status, 'success');
  assert.deepEqual(f.notices, ['抢场预检失败']);
  assert.deepEqual(f.events, task.logs.map(log => `[${task.id}] ${log.text}`));
  assert.equal(task.logs.length, 9);
});

for (const [margin, sendAt] of [[-185, -202], [undefined, -57], [0, -17]] as const) {
  test(`狙击按${margin ?? '全局'}提前量校时、复核和首发，只在发送前写一次在途标记`, async t => {
    const f = fixture(t, T - 310_000);
    const task = new Scheduler(f.deps).create({ ...request, fast: true, snipeMarginMs: margin });
    for (const offset of [-300000, -90000, -60000, -15000, -10000]) {
      await f.at(offset - 2);
      await f.at(offset);
    }
    await f.at(sendAt - 1);
    assert.equal(task.startedAt, T - 15000);
    assert.equal(task.status, 'running');
    assert.equal(task.creatingAt, undefined);
    assert.equal(f.writes.length, 7);
    const pending = Promise.withResolvers<{ order: typeof order }>();
    f.methods.createOrder = () => pending.promise;
    await f.at(sendAt);
    assert.deepEqual(f.calls, [
      ['stadiumDetail', -300000], ['matrixPrice', -90000], ['校时 12 false', -60000],
      ['保活至 5000', -60000], ['校时 4 true', -15000], [`等首发 ${sendAt}`, -15000],
      ['复核库存', -10000], ['createOrder', sendAt],
    ]);
    assert.equal(f.writes.length, 8);
    assert.equal(f.saved()[0].creatingAt, T + sendAt);
    pending.resolve({ order });
    await f.at(sendAt + 1);
    assert.equal(f.writes.length, 12);
    assert.equal(f.writes[8][0].orderId, 'mock');
    assert.equal(task.status, 'success');
    assert.equal(task.logs.length, 10);
    assert.equal(f.events.length, 10);
    assert.equal(f.orders.length, 1);
    assert.deepEqual(f.notices, ['建单成功']);
  });
}

test('任务先原子保存再启动，字段顺序、权限、日志裁剪和取消的两次写入保持不变', async t => {
  const f = fixture(t);
  const s = new Scheduler(f.deps);
  const warnings = Array.from({ length: 60 }, (_, i) => String(i));
  const task = s.create({
    ...request, releaseAt: T + 60000, fast: true, snipeMarginMs: -20, cardPay: true, maxCardPayment: 7000, warnings,
  });
  assert.equal(f.writes.length, 2);
  assert.deepEqual(f.writes[0][0].logs, warnings.map(n => ({ at: T, text: '⚠ ' + n })));
  assert.equal(f.writes[1][0].logs.at(-1)?.text, '等待开售 测试开售（60s）');
  s.cancel(task.id);
  await f.at(61000);
  const expected = {
    id: task.id, createdAt: T, date: request.date, plan: request.plan, mobile: '', mode: 'release',
    releaseAt: T + 60000, releaseText: '测试开售', confirm: true, accountKey: 'same', cardPay: true,
    maxCardPayment: 7000, allowFullPrice: false, fast: true, snipeMarginMs: -20, maxPrice: 10000,
    timeoutMs: 120000, deadlineAt: T + 180000, intervalMs: 300, status: 'cancelled', attempts: 0,
    logs: [...warnings.slice(2).map(n => ({ at: T, text: '⚠ ' + n })),
      { at: T, text: '等待开售 测试开售（60s）' }, { at: T, text: '已手动取消' }],
    finishedAt: T,
  };
  assert.equal(fs.readFileSync(f.tasksPath, 'utf8'), JSON.stringify([expected], null, 2) + '\n');
  assert.equal(fs.statSync(f.tasksPath).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(f.tasksPath)), ['tasks.json']);
  assert.equal(f.writes.length, 4);
  assert.deepEqual(f.writes.slice(2), [[expected], [expected]]);
  assert.equal(f.events.length, 63);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.notices, []);
});

test('首次替换文件失败，保留原文件并回滚内存，不启动新任务', async t => {
  const f = fixture(t);
  const initial = JSON.stringify([legacy('old', { status: 'cancelled' })]);
  fs.writeFileSync(f.tasksPath, initial);
  const s = new Scheduler(f.deps);
  f.replace.mock.mockImplementationOnce(() => { throw new Error('替换失败'); });
  assert.throws(() => s.create(request), /替换失败/);
  await f.at(1000);
  assert.equal(fs.readFileSync(f.tasksPath, 'utf8'), initial);
  assert.deepEqual(s.list().map(task => task.id), ['old']);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.notices, []);
});

for (const fault of ['写临时文件失败', '替换前失败', '替换成功后抛错', '第二次替换失败'] as const) {
  test(`取消时${fault}，按正式文件确认，成功事件和复盘只发一次`, async t => {
    const rename = fs.renameSync;
    const f = fixture(t);
    const finishes: string[] = [];
    const record: Replay['add'] = (phase, event) => {
      if (phase !== 'finish' || event.kind !== 'end') return;
      assert.equal(f.saved()[0].status, 'cancelled');
      finishes.push(event.outcome);
    };
    t.mock.method(Replay.prototype, 'add', record);
    const s = new Scheduler({ ...f.deps, replayDir: path.dirname(f.tasksPath) });
    const task = s.create({ ...request, releaseAt: T + 10000 });
    const initial = f.saved();
    const fail = () => { throw new Error('模拟磁盘异常'); };
    if (fault === '写临时文件失败') t.mock.method(fs, 'writeFileSync', fail, { times: 1 });
    if (fault === '替换前失败') f.replace.mock.mockImplementationOnce(fail);
    if (fault === '替换成功后抛错') {
      f.replace.mock.mockImplementationOnce((from, to) => {
        rename(from, to);
        fail();
      });
    }
    if (fault === '第二次替换失败') f.replace.mock.mockImplementationOnce(fail, f.replace.mock.callCount() + 1);

    if (fault === '写临时文件失败' || fault === '替换前失败') {
      assert.throws(() => s.cancel(task.id), /取消未确认/);
      assert.equal(task.status, 'failed');
      assert.match(task.message!, /取消未确认/);
      assert.deepEqual(task.logs, initial[0].logs);
      assert.deepEqual(f.saved(), initial);
      assert.deepEqual(finishes, []);
      assert.ok(!f.events.some(e => e.includes('已手动取消')));
      assert.throws(() => s.remove(task.id, true), /取消未确认/);
      assert.throws(() => s.create(request), /已有|取消未确认/);
      await f.at(12000);
      assert.deepEqual(f.calls, []);
    }
    const confirmed = s.cancel(task.id);
    assert.equal(confirmed.status, 'cancelled');
    assert.equal(s.cancel(task.id), confirmed, '重复取消不改写已确认结果');
    assert.equal(task.message, undefined);
    assert.equal(f.saved()[0].status, 'cancelled');
    assert.equal(f.saved()[0].logs.filter(l => l.text === '已手动取消').length, 1);
    assert.equal(f.events.filter(e => e.includes('已手动取消')).length, 1);
    assert.deepEqual(finishes, ['已取消']);
    assert.equal(new Scheduler(f.deps).list()[0].status, 'cancelled');
    await f.at(13000);
    assert.deepEqual(f.calls, []);
  });
}

test('取消回读失败不误报，库存迟到报错也不改写旧文件', async t => {
  const f = fixture(t);
  const query = Promise.withResolvers<never>();
  f.methods.matrixPrice = () => query.promise;
  const s = new Scheduler(f.deps);
  const task = s.create(request);
  await f.at(0);
  const initial = f.saved();
  const fail = () => { throw new Error('模拟读写失败'); };
  f.replace.mock.mockImplementationOnce(fail);
  t.mock.method(fs, 'readFileSync', fail, { times: 1 });
  assert.throws(() => s.cancel(task.id), /取消未确认/);
  query.reject(new Error('库存迟到报错'));
  await f.at(1000);
  assert.deepEqual(f.saved(), initial);
  assert.deepEqual(f.calls, [['matrixPrice', 0]]);
  assert.deepEqual(task.logs, initial[0].logs);
  assert.match(task.message!, /取消未确认/);
});

test('取消未确认后登录探测才报错，不覆盖提示、不继续捡漏', async t => {
  const f = fixture(t);
  f.methods.matrixPrice = () => { throw new LoginExpiredError('test', ['SESSION_EXPIRED']); };
  const probe = Promise.withResolvers<never>();
  f.methods.stadiumDetail = () => probe.promise;
  const s = new Scheduler(f.deps);
  const task = s.create({ ...request, mode: 'watch', until: T + 31000 });
  await f.at(0);
  await f.at(30000);
  assert.deepEqual(f.calls, [['matrixPrice', 0], ['stadiumDetail', 30000]]);
  f.replace.mock.mockImplementationOnce(() => { throw new Error('替换失败'); });
  assert.throws(() => s.cancel(task.id), /取消未确认/);
  await f.at(31000);
  probe.reject(new Error('迟到的探测失败'));
  await f.at(32000);
  assert.match(task.message!, /取消未确认/);
  assert.deepEqual(f.notices, ['捡漏暂停']);
  assert.equal(f.calls.length, 2);
});

for (const success of [true, false]) {
  test(`取消后预检才${success ? '成功' : '失败'}，不再写入任务或发出预检通知`, async t => {
    const f = fixture(t, T - 310000);
    const probe = Promise.withResolvers<object>();
    f.methods.stadiumDetail = () => probe.promise;
    const s = new Scheduler(f.deps);
    const task = s.create(request);
    await f.at(-300000);
    assert.deepEqual(f.calls, [['stadiumDetail', -300000]]);
    if (success) s.cancel(task.id);
    else {
      f.replace.mock.mockImplementationOnce(() => { throw new Error('替换失败'); });
      assert.throws(() => s.cancel(task.id), /取消未确认/);
    }
    const writes = f.writes.length;
    const events = f.events.length;
    if (success) probe.resolve({});
    else probe.reject(new Error('预检失败'));
    await f.at(-299999);
    await f.at(0);
    assert.deepEqual(f.notices, []);
    assert.equal(f.calls.length, 1);
    assert.equal(f.writes.length, writes);
    assert.equal(f.events.length, events);
  });
}

test('只留下建单未知文案的旧记录也须先核对，不能直接移除或重新建单', t => {
  const f = fixture(t);
  fs.writeFileSync(f.tasksPath, JSON.stringify([legacy('old', { status: 'failed', message: '建单请求没拿到结果' })]));
  const s = new Scheduler(f.deps);
  assert.throws(() => s.remove('old'), /核对/);
  assert.throws(() => s.create(request), /已有/);
  s.remove('old', true);
  assert.deepEqual(s.list(), []);
});

test('轮询请求未返回时取消，稍后库存命中也不会提交或重复通知', async t => {
  const f = fixture(t);
  const pending = Promise.withResolvers<{ records: MatrixCourt[] }>();
  f.methods.matrixPrice = () => pending.promise;
  const s = new Scheduler(f.deps);
  const task = s.create(request);
  await f.at(0);
  assert.equal(task.status, 'running');
  assert.deepEqual(f.calls, [['matrixPrice', 0]]);
  s.cancel(task.id);
  pending.resolve({ records });
  await f.at(1000);
  assert.deepEqual(f.calls, [['matrixPrice', 0]]);
  assert.equal(f.saved()[0].status, 'cancelled');
  assert.equal(f.events.length, 3);
  assert.deepEqual(f.notices, []);
});

for (const [name, extra] of [['定时', {}], ['捡漏', { mode: 'watch', until: T + 60_000 }]] as const) {
  test(`${name}任务创建后立即取消，不会被改回运行中，也不提交建单`, async t => {
    const f = fixture(t);
    const scheduler = new Scheduler(f.deps);
    const task = scheduler.create({ ...request, ...extra });
    assert.equal(scheduler.cancel(task.id).status, 'cancelled');
    for (const ms of [0, 1000, 5000]) await f.at(ms);
    assert.equal(scheduler.list()[0].status, 'cancelled');
    assert.equal(f.saved()[0].status, 'cancelled');
    assert.ok(!f.calls.some(([call]) => call === 'createOrder' || call === 'startCardPay'));
  });
}

test('建单已发出后拒绝取消，超时保留在途标记，阻止重试、换场和即时单', async t => {
  const f = fixture(t);
  const pending = Promise.withResolvers<never>();
  f.methods.createOrder = () => pending.promise;
  const s = new Scheduler(f.deps);
  const task = s.create({ ...request, fast: true });
  await f.at(0);
  assert.equal(f.saved()[0].creatingAt, T);
  assert.throws(() => s.cancel(task.id), /请求已经发出/);
  assert.equal(task.status, 'running');
  pending.reject(new Error('建单超时'));
  await f.at(1000);
  await f.at(130000);
  assert.equal(f.saved()[0].creatingAt, T);
  assert.equal(task.status, 'failed');
  assert.match(task.message!, /可能已经建单/);
  assert.throws(() => s.create(request), /已有/);
  await assert.rejects(s.bookNow(request, select(records, config.plan)!, f.api, config, false), /已有/);
  assert.deepEqual(f.calls, [['matrixPrice', 0], ['createOrder', 0]]);
  assert.deepEqual(f.notices, ['建单结果未知']);
  assert.equal(f.orders.length, 0);
});

test('同账号同日自动任务与即时单双向互斥，不拦截探路、不同日期及不同账号', async t => {
  const f = fixture(t);
  const s = new Scheduler(f.deps);
  const selection = select(records, config.plan)!;
  const book = () => s.bookNow(request, selection, f.api, config, false);
  const waiting = s.create({ ...request, releaseAt: T + 10000 });
  assert.throws(() => s.create(request), /已有/);
  await assert.rejects(book(), /已有/);
  for (const extra of [{ confirm: false }, { date: '2030-01-04' }, { accountKey: 'second' }]) {
    s.cancel(s.create({ ...request, ...extra, releaseAt: T + 10000 }).id);
  }
  assert.equal(f.calls.length, 0);
  s.cancel(waiting.id);
  const pending = Promise.withResolvers<{ order: typeof order }>();
  f.methods.createOrder = () => pending.promise;
  const placed = book();
  await f.at(0);
  assert.equal(f.saved().find(task => task.immediate)?.creatingAt, T);
  assert.throws(() => s.create(request), /已有/);
  pending.resolve({ order });
  await placed;
  assert.throws(() => s.create(request), /已有/);
  assert.deepEqual(f.calls.map(([name]) => name), [
    'checkSelectedPiece', 'conditionCheck', 'totalDiscountItems', 'createOrder', 'myInfo',
  ]);
  assert.equal(f.orders.length, 1);
  assert.deepEqual(f.notices, []);
  assert.ok(s.view().every(task => !task.immediate));
});

test('账号变化和定时登录失效均停止，只通知一次', async t => {
  const f = fixture(t);
  let account = 'second';
  f.deps.getApi = () => ({ api: f.api, config, accountKey: async () => account });
  const s = new Scheduler(f.deps);
  const changed = s.create(request);
  await f.at(0);
  assert.equal(changed.status, 'failed');
  assert.match(changed.message!, /登录账号与挂任务时不同/);
  assert.deepEqual(f.calls, []);
  account = 'same';
  f.methods.matrixPrice = () => { throw new LoginExpiredError('test', ['SESSION_EXPIRED']); };
  const expired = s.create(request);
  await f.at(0);
  await f.at(60000);
  assert.equal(expired.status, 'failed');
  assert.match(expired.message!, /登录态失效/);
  assert.deepEqual(f.calls, [['matrixPrice', 0]]);
  assert.deepEqual(f.notices, ['订场任务停止', '订场任务停止']);
});

test('捡漏登录失效暂停，30 秒后验证同账号，恢复沿用原截止', async t => {
  const f = fixture(t);
  f.methods.matrixPrice = () => { throw new LoginExpiredError('test', ['SESSION_EXPIRED']); };
  const task = new Scheduler(f.deps).create({ ...request, mode: 'watch', until: T + 31000, confirm: false });
  await f.at(0);
  assert.equal(f.saved()[0].loginPaused, true);
  assert.equal(task.status, 'running');
  f.methods.matrixPrice = () => ({ records });
  await f.at(29998);
  await f.at(30000);
  assert.deepEqual(f.calls, [['matrixPrice', 0], ['stadiumDetail', 30000], ['matrixPrice', 30000]]);
  assert.deepEqual(f.notices, ['捡漏暂停']);
  assert.equal(task.loginPaused, false);
  assert.equal(task.status, 'success');
  assert.equal(task.until, T + 31000);
  assert.equal(task.logs.length, 6);
});

test('捡漏核验账号时失效，只在换入新登录后查场；再失效也不重复探测', async t => {
  const f = fixture(t);
  let session = 1;
  f.deps.getApi = () => {
    const current = session;
    return {
      api: f.api, config, loginChanged: () => current !== session,
      accountKey: async () => {
        if (current === 1) throw new LoginExpiredError('account', ['SESSION_EXPIRED']);
        return 'same';
      },
    };
  };
  f.methods.stadiumDetail = () => {
    if (session === 2) throw new LoginExpiredError('venue', ['SESSION_EXPIRED']);
    return {};
  };
  const task = new Scheduler(f.deps).create({ ...request, mode: 'watch', until: T + 121000, confirm: false });
  await f.at(0);
  await f.at(30000);
  assert.equal(task.loginPaused, true);
  assert.deepEqual(f.calls, []);
  session = 2;
  await f.at(60000);
  await f.at(90000);
  assert.deepEqual(f.calls, [['stadiumDetail', 60000]]);
  session = 3;
  await f.at(120000);
  assert.deepEqual(f.calls, [['stadiumDetail', 60000], ['stadiumDetail', 120000], ['matrixPrice', 120000]]);
  assert.equal(task.status, 'success');
  assert.equal(task.until, T + 121000);
  assert.deepEqual(f.notices, ['捡漏暂停']);
});

test('捡漏查场失效后登录未变，等到原截止也不再联网', async t => {
  const f = fixture(t);
  f.deps.getApi = () => ({ api: f.api, config, loginChanged: () => false });
  f.methods.matrixPrice = () => { throw new LoginExpiredError('matrix', ['SESSION_EXPIRED']); };
  const task = new Scheduler(f.deps).create({ ...request, mode: 'watch', until: T + 61000, confirm: false, accountKey: undefined });
  for (const ms of [0, 30000, 60000, 61000]) await f.at(ms);
  assert.equal(task.status, 'failed');
  assert.match(task.message!, /截止前登录态未恢复/);
  assert.deepEqual(f.calls, [['matrixPrice', 0]]);
});

test('捡漏新会话验证遇网络错误可再试，换号后不能继续抢场', async t => {
  const f = fixture(t);
  let session = 1;
  f.deps.getApi = () => {
    const current = session;
    return {
      api: f.api, config, loginChanged: () => current !== session,
      accountKey: async () => current === 1 ? 'same' : 'other',
    };
  };
  f.methods.matrixPrice = () => { throw new LoginExpiredError('matrix', ['SESSION_EXPIRED']); };
  f.methods.stadiumDetail = () => { throw new Error('网络超时'); };
  const task = new Scheduler(f.deps).create({ ...request, mode: 'watch', until: T + 91000 });
  await f.at(0);
  await f.at(30000);
  session = 2;
  await f.at(60000);
  f.methods.stadiumDetail = () => ({});
  await f.at(90000);
  assert.equal(task.status, 'failed');
  assert.match(task.message!, /登录账号与挂任务时不同/);
  assert.deepEqual(f.calls, [['matrixPrice', 0], ['stadiumDetail', 60000], ['stadiumDetail', 90000]]);
});

test('查询限流先退避两倍间隔，建单限流按未知结果停止', async t => {
  const f = fixture(t);
  f.methods.matrixPrice = () => { throw new MtopError('限流', 'test', ['FAIL_SYS_LIMIT_FLOW']); };
  f.methods.createOrder = () => { throw new MtopError('限流', 'test', ['FAIL_BIZ_ORDER_CREATE_RATE_LIMIT']); };
  const task = new Scheduler(f.deps).create(request);
  await f.at(0);
  f.methods.matrixPrice = () => ({ records });
  await f.at(599);
  assert.deepEqual(f.calls, [['matrixPrice', 0]]);
  await f.at(600);
  await f.at(121000);
  assert.deepEqual(f.calls, [
    ['matrixPrice', 0], ['matrixPrice', 600], ['checkSelectedPiece', 600], ['conditionCheck', 600],
    ['totalDiscountItems', 600], ['createOrder', 600],
  ]);
  assert.equal(task.status, 'failed');
  assert.equal(task.creatingAt, T + 600);
  assert.deepEqual(f.notices, ['建单结果未知']);
});

test('狙击建单冷却与支付未知都只发一次，核对标记先于后续操作落盘', async t => {
  for (const stage of ['建单冷却', '支付未知'] as const) {
    await t.test(stage, async ctx => {
      const f = fixture(ctx, T - 310000);
      const s = new Scheduler(f.deps);
      let beforeSubmit: Task | undefined;
      let beforePayment: Task | undefined;
      f.methods.createOrder = () => {
        beforeSubmit = f.saved()[0];
        if (stage === '建单冷却') throw new MtopError('冷却', 'test', ['FAIL_BIZ_ORDER_CREATE_RATE_LIMIT']);
        return { order };
      };
      f.methods.startCardPay = () => {
        beforePayment = f.saved()[0];
        throw new Error('支付超时');
      };
      const task = s.create({ ...request, fast: true, cardPay: true, maxCardPayment: 7000 });
      for (const offset of [-300000, -90000, -60000, -15000, -10000, -57, 121000]) await f.at(offset);
      const paymentUnknown = stage === '支付未知';
      assert.equal(beforeSubmit?.creatingAt, T - 57);
      assert.equal(beforeSubmit?.orderId, undefined);
      assert.equal(beforePayment?.orderId, paymentUnknown ? 'mock' : undefined);
      assert.equal(task.status, paymentUnknown ? 'success' : 'failed');
      assert.equal(f.saved()[0].paymentUnknown, paymentUnknown ? true : undefined);
      assert.equal(f.orders.length, paymentUnknown ? 1 : 0);
      assert.equal(f.writes.length, paymentUnknown ? 13 : 10);
      assert.equal(f.events.length, paymentUnknown ? 11 : 9);
      assert.deepEqual(f.notices, [paymentUnknown ? '建单成功' : '建单结果未知']);
      assert.deepEqual(f.calls.filter(([name]) => ['createOrder', 'startCardPay', 'matrixPrice'].includes(name)), [
        ['matrixPrice', -90000], ['createOrder', -57], ...(paymentUnknown ? [['startCardPay', -57]] : []),
      ]);
      assert.throws(() => s.create(request), /已有/);
    });
  }
});

test('同一任务等待期间再次请求启动，仍只经过一次等待和一次执行', async t => {
  const f = fixture(t, T - 2000);
  const s = new Scheduler(f.deps);
  const task = s.create({ ...request, confirm: false });
  // 公开入口不会主动二次启动，直接触发启动保护以验证重入。
  s['launch'](task);
  await f.at(-1500);
  assert.deepEqual(f.calls, [['matrixPrice', -1500]]);
  assert.equal(task.logs.filter(log => log.text.startsWith('等待开售')).length, 1);
  assert.equal(task.logs.filter(log => log.text === '开抢').length, 1);
});

test('即时单前置校验期间已有同日任务挂上，发单前再次拦截', async t => {
  const f = fixture(t);
  const s = new Scheduler(f.deps);
  const pending = s.bookNow(request, select(records, config.plan)!, f.api, config, false);
  const task = s.create({ ...request, releaseAt: T + 5000 });
  await assert.rejects(pending, /已有/);
  assert.deepEqual(f.calls.map(([name]) => name), ['checkSelectedPiece', 'conditionCheck', 'totalDiscountItems']);
  assert.deepEqual(f.saved().map(entry => entry.id), [task.id]);
  s.cancel(task.id);
});

test('在途标记无法持久化时终止，零建单、零扣款', async t => {
  const f = fixture(t);
  f.deps.onEvent = text => {
    if (text.includes('前置校验通过')) f.replace.mock.mockImplementationOnce(() => { throw new Error('替换失败'); });
  };
  const task = new Scheduler(f.deps).create({ ...request, cardPay: true, maxCardPayment: 7000 });
  await f.at(0);
  assert.equal(task.status, 'failed');
  assert.match(task.message!, /无法保存建单状态/);
  assert.equal(f.saved()[0].creatingAt, undefined);
  assert.deepEqual(f.calls.map(([name]) => name), [
    'matrixPrice', 'checkSelectedPiece', 'conditionCheck', 'totalDiscountItems', 'optimumDiscount',
  ]);
  assert.deepEqual(f.notices, ['订场任务停止']);
});
