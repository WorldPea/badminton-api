import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Api, MatrixCourt } from './api.ts';
import type { AppConfig } from './config.ts';
import { LoginExpiredError, MtopError } from './mtop.ts';
import { Scheduler, type Task, type TaskInput } from './scheduler.ts';

const config: AppConfig = {
  stadiumId: 1,
  propertyValueId: 2,
  contactMobile: '',
  plan: { windows: [['10:00', '11:00']], courts: ['B7'], courtsNeeded: 1 },
  release: { daysBefore: 2, time: '07:00:00', tzOffset: '+08:00' },
  pollIntervalMs: 300,
  maxPrice: 50000,
};

const records: MatrixCourt[] = [
  {
    name: 'B7',
    capacity: 6,
    rowList: [
      {
        startTime: '10:00',
        endTime: '11:00',
        inventory: 1,
        price: 8000,
        originPrice: 8000,
        pieceId: 1,
        reserveId: 'B7-10',
        commodityId: 'sku',
        mergedCells: 2,
        inSell: 'AVALIABLE_FOR_SALE',
        lock: false,
        overdue: false,
        curUserOrder: null,
      },
    ],
  },
];

function tasksFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-test-')), 'tasks.json');
}

function input(overrides: Partial<TaskInput> = {}): TaskInput {
  return {
    date: '2026-12-10',
    plan: config.plan,
    mobile: '13800138000',
    releaseAt: Date.now() + 2000,
    releaseText: '测试开售',
    confirm: false,
    maxPrice: 50000,
    intervalMs: 5,
    timeoutMs: 1000,
    ...overrides,
  };
}

/** 记录每次 getApi 和接口调用的假依赖 */
function fakeDeps(methods: Partial<Record<keyof Api, () => unknown>> = {}) {
  const seen = { getApi: 0, calls: [] as string[], notices: [] as string[] };
  const getApi = () => {
    seen.getApi += 1;
    const api = new Proxy({} as Api, {
      get: (_, name: string) => async () => {
        seen.calls.push(name);
        const fn = methods[name as keyof Api];
        if (!fn) throw new Error(`没预期会调用 ${name}`);
        return fn();
      },
    });
    return { api, config };
  };
  const notify = (title: string) => {
    seen.notices.push(title);
  };
  return { seen, getApi, notify };
}

async function until(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('取消或移除后，到点也不跑', async () => {
  const { seen, getApi, notify } = fakeDeps({ matrixPrice: () => ({ records }) });
  const scheduler = new Scheduler({ watchSlowIntervalMs: 0, getApi, notify, tasksPath: tasksFile() });
  const cancelled = scheduler.create(input({ confirm: true }));
  const removed = scheduler.create(input({ confirm: true, date: '2026-12-11' }));
  scheduler.cancel(cancelled.id);
  assert.throws(() => scheduler.remove(removed.id), /先取消/);
  scheduler.cancel(removed.id);
  scheduler.remove(removed.id);

  // 等过开售时刻（任务按 releaseAt = 现在 + 2 秒挂）
  await new Promise((r) => setTimeout(r, 2300));
  assert.equal(seen.getApi, 0);
  assert.deepEqual(seen.calls, []);
  assert.equal(scheduler.list().length, 1);
  assert.equal(scheduler.list()[0].status, 'cancelled');
});

test('等待期间重新导入的登录态，开抢时能用上', async () => {
  let token = 'old';
  const used: string[] = [];
  const { getApi: base, notify } = fakeDeps();
  const getApi = () => {
    const current = token;
    const { config: c } = base();
    const api = new Proxy({} as Api, {
      get: (_, name: string) => async () => {
        if (name !== 'matrixPrice') throw new Error(`没预期会调用 ${name}`);
        used.push(current);
        return { records };
      },
    });
    return { api, config: c };
  };
  const scheduler = new Scheduler({ watchSlowIntervalMs: 0, getApi, notify, tasksPath: tasksFile() });
  const task = scheduler.create(input());
  token = 'new';

  await until(() => task.status === 'success');
  assert.deepEqual(used, ['new']);
});

test('重启时：建单中的任务不重跑，错过窗口的任务标失败', () => {
  const file = tasksFile();
  const base = { ...input(), timeoutMs: 1000, intervalMs: 5, createdAt: Date.now(), attempts: 0, logs: [] };
  const tasks: Task[] = [
    { ...base, id: 'creating', status: 'running', releaseAt: Date.now() - 10_000, creatingAt: Date.now() - 5000 },
    { ...base, id: 'missed', status: 'waiting', releaseAt: Date.now() - 3600_000 },
  ];
  fs.writeFileSync(file, JSON.stringify(tasks));

  const { seen, getApi, notify } = fakeDeps();
  const scheduler = new Scheduler({ watchSlowIntervalMs: 0, getApi, notify, tasksPath: file });
  const byId = new Map(scheduler.list().map((t) => [t.id, t]));

  assert.equal(byId.get('creating')?.status, 'failed');
  assert.match(byId.get('creating')?.message ?? '', /核对/);
  assert.equal(byId.get('missed')?.status, 'failed');
  assert.match(byId.get('missed')?.message ?? '', /错过/);
  assert.equal(seen.getApi, 0);
  assert.deepEqual(seen.notices, ['建单结果未知']);
});

test('挂一个已经开售的任务，立刻开抢', async () => {
  const { getApi, notify } = fakeDeps({ matrixPrice: () => ({ records }) });
  const scheduler = new Scheduler({ watchSlowIntervalMs: 0, getApi, notify, tasksPath: tasksFile() });
  const task = scheduler.create(input({ releaseAt: Date.now() - 3600_000 }));

  await until(() => task.status === 'success');
  assert.match(task.message ?? '', /只探路/);
});

test('任务文件整体替换：不留临时文件，内容完整、权限 0600', () => {
  const file = tasksFile();
  const { getApi, notify } = fakeDeps();
  const scheduler = new Scheduler({ watchSlowIntervalMs: 0, getApi, notify, tasksPath: file });
  const task = scheduler.create(input({ releaseAt: Date.now() + 3600_000 }));
  scheduler.cancel(task.id);

  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['tasks.json']);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Task[];
  assert.equal(saved[0].status, 'cancelled');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('开抢前预检失败只提醒，不终止任务', async () => {
  const { seen, getApi, notify } = fakeDeps({
    stadiumDetail: () => {
      throw new LoginExpiredError('x', ['FAIL_BIZ_SESSION_EXPIRED']);
    },
  });
  const scheduler = new Scheduler({ watchSlowIntervalMs: 0, getApi, notify, tasksPath: tasksFile() });
  const task = scheduler.create(input({ releaseAt: Date.now() + 90_000 }));

  await until(() => seen.notices.length > 0);
  assert.deepEqual(seen.notices, ['抢场预检失败']);
  assert.equal(task.status, 'waiting');
  assert.ok(task.logs.some((l) => l.text.startsWith('预检失败')));
  scheduler.cancel(task.id);
});

// ---------- 捡漏（watch） ----------

const notBookable: MatrixCourt[] = [
  { name: 'B7', capacity: 6, rowList: [{ ...records[0].rowList[0], inventory: 0 }] },
];

function watchInput(overrides: Partial<TaskInput> = {}): TaskInput {
  return input({
    mode: 'watch',
    date: '2030-12-10',
    until: Date.now() + 60_000,
    releaseAt: Date.now(),
    intervalMs: 5,
    ...overrides,
  });
}

test('捡漏：登录态失效暂停并通知，清掉 creatingAt，恢复后自动继续并成功', async () => {
  let token = 'old';
  let matrixCalls = 0;
  const notices: string[] = [];
  const getApi = () => ({
    api: {
      matrixPrice: async () => {
        matrixCalls += 1;
        if (matrixCalls >= 2 && token === 'old') throw new LoginExpiredError('x', ['FAIL_SYS_SESSION_EXPIRED']);
        return { records: token === 'old' ? notBookable : records };
      },
      stadiumDetail: async () => {
        if (token === 'old') throw new LoginExpiredError('x', ['FAIL_SYS_SESSION_EXPIRED']);
        return { name: '馆' };
      },
    } as unknown as Api,
    config,
  });
  const scheduler = new Scheduler({ watchSlowIntervalMs: 0,
    getApi,
    notify: (title) => notices.push(title),
    tasksPath: tasksFile(),
    loginRetryMs: 30,
  });
  const task = scheduler.create(watchInput());
  task.creatingAt = Date.now(); // 模拟残留的建中标记，暂停时应被清掉

  await until(() => Boolean(task.loginPaused));
  assert.equal(task.status, 'running');
  assert.equal(task.creatingAt, undefined);
  assert.deepEqual(notices, ['捡漏暂停']);
  assert.ok(task.logs.some((l) => l.text.includes('登录态失效，等待重新导入')));

  token = 'new';
  await until(() => task.status === 'success', 8000);
  assert.match(task.message ?? '', /只探路/);
  assert.ok(task.logs.some((l) => l.text.includes('登录态恢复，继续捡漏')));
  assert.ok(!task.loginPaused);
});

test('捡漏：登录暂停期间可取消，取消后不再探测登录态', async () => {
  let detailCalls = 0;
  const getApi = () => ({
    api: {
      matrixPrice: async () => {
        throw new LoginExpiredError('x', ['FAIL_SYS_SESSION_EXPIRED']);
      },
      stadiumDetail: async () => {
        detailCalls += 1;
        throw new LoginExpiredError('x', ['FAIL_SYS_SESSION_EXPIRED']);
      },
    } as unknown as Api,
    config,
  });
  const scheduler = new Scheduler({ watchSlowIntervalMs: 0, getApi, notify: () => {}, tasksPath: tasksFile(), loginRetryMs: 30 });
  const task = scheduler.create(watchInput());
  await until(() => Boolean(task.loginPaused));
  scheduler.cancel(task.id);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(task.status, 'cancelled');
  const after = detailCalls;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(detailCalls, after);
});

test('捡漏：重启后 deadline 仍是 until，到点即失败，不随重启后移', async () => {
  const file = tasksFile();
  const base = {
    ...input({ date: '2030-12-10' }),
    id: 'watch-restart',
    createdAt: Date.now() - 60_000,
    mode: 'watch' as const,
    releaseAt: Date.now() - 60_000,
    releaseText: '捡漏至 12-10 14:00',
    until: Date.now() + 400,
    timeoutMs: 60_000,
    status: 'running' as const,
    attempts: 3,
    logs: [],
  };
  fs.writeFileSync(file, JSON.stringify([base]));
  const { getApi, notify } = fakeDeps({ matrixPrice: () => ({ records: notBookable }) });
  const scheduler = new Scheduler({ watchSlowIntervalMs: 0, getApi, notify, tasksPath: file });
  const task = scheduler.list().find((t) => t.id === 'watch-restart')!;
  // 若 deadline 误用 releaseAt+timeoutMs（60s），这里会等到超时
  await until(() => task.status === 'failed', 5000);
  assert.match(task.message ?? '', /截止前没捡到/);
});

test('捡漏：重启时已过 until 标失败，未到 until 继续跑', async () => {
  const file = tasksFile();
  const base = {
    ...input({ date: '2030-12-10' }),
    createdAt: Date.now() - 60_000,
    mode: 'watch' as const,
    releaseAt: Date.now() - 60_000,
    releaseText: '捡漏至 12-10 14:00',
    timeoutMs: 50,
    attempts: 0,
    logs: [],
  };
  fs.writeFileSync(
    file,
    JSON.stringify([
      { ...base, id: 'watch-expired', status: 'running', until: Date.now() - 1000 },
      { ...base, id: 'watch-alive', status: 'running', until: Date.now() + 60_000 },
    ]),
  );
  const { getApi, notify } = fakeDeps({ matrixPrice: () => ({ records: notBookable }) });
  const scheduler = new Scheduler({ watchSlowIntervalMs: 0, getApi, notify, tasksPath: file });
  const byId = new Map(scheduler.list().map((t) => [t.id, t]));
  assert.equal(byId.get('watch-expired')?.status, 'failed');
  assert.match(byId.get('watch-expired')?.message ?? '', /错过了捡漏截止/);
  await new Promise((r) => setTimeout(r, 150));
  // releaseAt 早已过去且 timeoutMs 只有 50ms：定时任务会被标错过，捡漏任务继续跑
  assert.equal(byId.get('watch-alive')?.status, 'running');
  scheduler.cancel('watch-alive');
});

test('捡漏：该时段已有本人订单时以成功结束', async () => {
  const own: MatrixCourt[] = [
    { name: 'B7', capacity: 6, rowList: [{ ...records[0].rowList[0], curUserOrder: { orderId: 'o1' } }] },
  ];
  const { getApi, notify } = fakeDeps({ matrixPrice: () => ({ records: own }) });
  const scheduler = new Scheduler({ watchSlowIntervalMs: 0, getApi, notify, tasksPath: tasksFile() });
  const task = scheduler.create(watchInput());
  await until(() => task.status === 'success');
  assert.equal(task.message, '该时段已有你的订单，停止捡漏');
});

test('捡漏：目标时段都已开始时失败', async () => {
  const { getApi, notify } = fakeDeps({ matrixPrice: () => ({ records }) });
  const scheduler = new Scheduler({ watchSlowIntervalMs: 0, getApi, notify, tasksPath: tasksFile() });
  const task = scheduler.create(watchInput({ date: '2020-01-01' }));
  await until(() => task.status === 'failed');
  assert.equal(task.message, '目标时段都已开始');
});

test('捡漏：忽略 fast，间隔缺省 10 秒', async () => {
  const { getApi, notify } = fakeDeps({ matrixPrice: () => ({ records }) });
  const scheduler = new Scheduler({ watchSlowIntervalMs: 0, getApi, notify, tasksPath: tasksFile() });
  const task = scheduler.create(watchInput({ intervalMs: undefined, fast: true }));
  assert.equal(task.mode, 'watch');
  assert.equal(task.fast, false);
  assert.equal(task.intervalMs, 10_000);
  await until(() => task.status === 'success');
});

test('捡漏：每次查询记一条内存流水，只留最近 30 条，不写进 tasks.json', async () => {
  const file = tasksFile();
  const { getApi, notify } = fakeDeps({ matrixPrice: () => ({ records: notBookable }) });
  const scheduler = new Scheduler({ watchSlowIntervalMs: 0, getApi, notify, tasksPath: file });
  const task = scheduler.create(watchInput());
  await until(() => task.attempts >= 40);
  scheduler.cancel(task.id);
  const polls = scheduler.view().find((t) => t.id === task.id)?.polls ?? [];
  assert.equal(polls.length, 30);
  assert.match(polls.at(-1)!.text, /^第 \d+ 次查询 · \d+ms$/);
  assert.ok(!('polls' in task));
  assert.ok(!fs.readFileSync(file, 'utf8').includes('polls'));
  scheduler.remove(task.id);
  assert.equal(scheduler.view().length, 0);
});

test('老格式任务（无 mode）仍按定时抢场处理', async () => {
  const file = tasksFile();
  const base = {
    ...input(),
    id: 'legacy',
    createdAt: Date.now(),
    releaseAt: Date.now() + 150,
    status: 'waiting' as const,
    attempts: 0,
    logs: [],
  };
  fs.writeFileSync(file, JSON.stringify([base]));
  const { getApi, notify } = fakeDeps({ matrixPrice: () => ({ records }) });
  const scheduler = new Scheduler({ watchSlowIntervalMs: 0, getApi, notify, tasksPath: file });
  const task = scheduler.list()[0];
  assert.equal(task.mode, undefined);
  await until(() => task.status === 'success');
  assert.match(task.message ?? '', /只探路/);
});

test('同日自动任务防重，只探路仍可建立，取消后可重新挂', () => {
  const { getApi, notify } = fakeDeps();
  const s = new Scheduler({ getApi, notify, tasksPath: tasksFile() });
  const first = s.create(input({ confirm: true }));
  try {
    assert.throws(() => s.create(input({ confirm: true, mode: 'watch', until: Date.now() + 5000 })), /已有/);
    const preview = s.create(input());
    s.cancel(preview.id);
    s.remove(preview.id);
    s.cancel(first.id);
    const next = s.create(input({ confirm: true }));
    s.cancel(next.id);
  } finally {
    for (const t of s.list()) if (t.status === 'waiting' || t.status === 'running') s.cancel(t.id);
  }
});

test('任务文件损坏禁止当空任务覆盖', () => {
  const file = tasksFile();
  fs.writeFileSync(file, '[{');
  const { getApi, notify } = fakeDeps();
  assert.throws(() => new Scheduler({ getApi, notify, tasksPath: file }));
  assert.equal(fs.readFileSync(file, 'utf8'), '[{');
});

test('已有订单号的在途任务重启只核对原单，禁止同日另建', () => {
  const file = tasksFile();
  fs.writeFileSync(file, JSON.stringify([{ ...input({ confirm: true }), id: 'pending',
    createdAt: Date.now(), status: 'running', attempts: 1, logs: [], orderId: 'pending-order',
    creatingAt: Date.now() }]));
  const { getApi, notify, seen } = fakeDeps();
  const s = new Scheduler({ getApi, notify, tasksPath: file });
  assert.equal(s.list()[0].status, 'success');
  assert.equal(s.list()[0].paymentUnknown, true);
  assert.throws(() => s.create(input({ confirm: true })), /已有/);
  assert.equal(seen.getApi, 0);
});

test('自动任务换账号后不允许下单', async () => {
  const { getApi, notify, seen } = fakeDeps({ matrixPrice: () => ({ records }) });
  const s = new Scheduler({ getApi: () => ({ ...getApi(), accountKey: async () => 'second' }), notify, tasksPath: tasksFile() });
  const t = s.create(input({ releaseAt: Date.now(), confirm: true, fast: true, accountKey: 'first' }));
  await until(() => t.status === 'failed');
  assert.match(t.message ?? '', /账号/);
  assert.equal(seen.calls.includes('createOrder'), false);
});

test('复核校时期间取消，不得复活任务或建单', async (ctx) => {
  const start = Date.now();
  const releaseAt = start + 180_000;
  const { seen, getApi, notify } = fakeDeps({
    matrixPrice: () => ({ records }), stadiumDetail: () => ({}),
    createOrder: () => { throw new Error('unexpected order'); },
  });
  const pause = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const clock = {
    rtt: 12,
    now: () => releaseAt,
    waitUntil: async (_at: number, alive?: () => boolean) => alive?.() ?? true,
    calibrate: async (n: number) => {
      if (n === 4) { reached.resolve(); await pause.promise; }
      return { offset: 0, rtt: 12, samples: n };
    },
  };
  const s = new Scheduler({ getApi, notify, tasksPath: tasksFile(), clock, keepWarm: () => {} });
  ctx.mock.method(s as any, 'sleepUntil', async () => true);
  const t = s.create(input({ releaseAt, confirm: true, fast: true }));
  await reached.promise;
  s.cancel(t.id);
  pause.resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(t.status, 'cancelled');
  assert.equal(seen.calls.includes('createOrder'), false);
});

test('准点任务原价超限不得发单', async (ctx) => {
  const releaseAt = Date.now() + 180_000;
  const { seen, getApi, notify } = fakeDeps({
    matrixPrice: () => ({ records }), stadiumDetail: () => ({}),
    createOrder: () => { throw new Error('unexpected order'); },
  });
  const clock = {
    rtt: 12, now: () => releaseAt, waitUntil: async () => true,
    calibrate: async (n: number) => ({ offset: 0, rtt: 12, samples: n }),
  };
  const s = new Scheduler({ getApi, notify, tasksPath: tasksFile(), clock, keepWarm: () => {} });
  ctx.mock.method(s as any, 'sleepUntil', async () => true);
  const t = s.create(input({ releaseAt, confirm: true, fast: true, maxPrice: 5000 }));
  await until(() => t.status === 'failed');
  assert.equal(seen.calls.includes('createOrder'), false);
  assert.match(t.message ?? '', /上限/);
});

test('旧自动任务没有账号信息时重启不得代新账号建单', async () => {
  const file = tasksFile();
  const { getApi, notify, seen } = fakeDeps({ matrixPrice: () => ({ records }) });
  fs.writeFileSync(file, JSON.stringify([{ ...input({ releaseAt: Date.now(), confirm: true, fast: true }),
    id: 'legacy-auto', createdAt: Date.now(), status: 'running', attempts: 0, logs: [] }]));
  const s = new Scheduler({ getApi, notify, tasksPath: file });
  await until(() => s.list()[0].status === 'failed');
  assert.match(s.list()[0].message ?? '', /账号/);
  assert.equal(seen.calls.includes('createOrder'), false);
});

test('捡漏查询账号时登录失效走暂停恢复，不直接结束', async () => {
  let valid = false;
  const { getApi, notify } = fakeDeps({ matrixPrice: () => ({ records }), stadiumDetail: () => ({}) });
  const s = new Scheduler({ getApi: () => ({ ...getApi(), accountKey: async () => {
    if (!valid) throw new LoginExpiredError('test', ['FAIL_BIZ_SESSION_EXPIRED']);
    return 'same';
  } }), notify, tasksPath: tasksFile(), loginRetryMs: 20 });
  const task = s.create(watchInput({ accountKey: 'same' }));
  await until(() => task.loginPaused || task.status === 'failed');
  assert.equal(task.loginPaused, true);
  valid = true;
  await until(() => task.status === 'success');
});

test('删除面板记录不会解除已成交的同日保护，确认已关闭后可重订', () => {
  const file = tasksFile();
  const { getApi, notify } = fakeDeps();
  const req = input({ date: '2099-12-19', confirm: true, accountKey: 'first' });
  fs.writeFileSync(file, JSON.stringify([{ ...req, id: 'done', createdAt: Date.now(), status: 'success',
    attempts: 1, logs: [], orderId: 'existing', creatingAt: Date.now() }]));
  const s = new Scheduler({ getApi, notify, tasksPath: file });
  s.remove('done');
  assert.equal(s.view().length, 0);
  assert.throws(() => s.create(req), /已有/);
  const recovered = new Scheduler({ getApi, notify, tasksPath: file });
  assert.throws(() => recovered.create(req), /已有/);
  recovered.observeOrder({ orderId: 'existing', status: 'CLOSED' } as any);
  const next = recovered.create(req);
  recovered.cancel(next.id);
});

test('结果未知的任务须确认核对过才能移除，查到付款结果后不再算未知', () => {
  const file = tasksFile();
  const { getApi, notify } = fakeDeps();
  const saved = (id: string, date: string, extra: object) => ({ ...input({ date, confirm: true, accountKey: 'first' }), id, createdAt: 1,
    status: 'success', attempts: 1, logs: [], ...extra });
  fs.writeFileSync(file, JSON.stringify([
    saved('sent', '2099-12-19', { status: 'failed', creatingAt: 1 }),
    saved('paid', '2099-12-18', { orderId: 'o1', creatingAt: 1, paymentUnknown: true }),
    saved('closed', '2099-12-17', { orderId: 'o2', creatingAt: 1, paymentUnknown: true }),
  ]));
  const s = new Scheduler({ getApi, notify, tasksPath: file });
  const again = (date: string) => s.create(input({ date, confirm: true, accountKey: 'first', releaseAt: Date.now() + 3600_000 }));
  for (const id of ['sent', 'paid', 'closed']) assert.throws(() => s.remove(id), /结果未知/, id);
  assert.throws(() => again('2099-12-19'), /已有/, '被拒绝的移除不影响同日保护');

  // 仍未付款时付款结果还是未知。
  for (const status of ['UNPAID', 'PAID']) {
    s.observeOrder({ orderId: 'o1', status });
    if (status === 'UNPAID') assert.throws(() => s.remove('paid'), /结果未知/);
  }
  s.observeOrder({ orderId: 'o2', status: 'CLOSED' });
  assert.equal(s.list().find(t => t.id === 'paid')!.paymentUnknown, false);
  s.remove('paid');
  s.remove('closed');
  s.remove('sent', true);
  assert.deepEqual(s.view(), []);
  assert.throws(() => again('2099-12-18'), /已有/, '有订单的记录只是隐藏');
  for (const date of ['2099-12-17', '2099-12-19']) s.cancel(again(date).id);
});

test('实时查单仅同步已支付的原单，重启不再提示未知，超时证据和同日保护仍在', ctx => {
  const file = tasksFile();
  const { getApi, notify, seen } = fakeDeps();
  const original = {
    ...input({ date: '2099-12-26', confirm: true, accountKey: 'first' }), id: 'paid', createdAt: 1,
    status: 'success', attempts: 1, creatingAt: 2, finishedAt: 3, price: 50000, orderId: 'o1', paymentUnknown: true,
    message: '已建单，支付结果待核对', logs: [{ at: 3, text: '储值卡支付待核对（系统超时）' }],
  };
  const other = { ...original, id: 'other', orderId: 'o2', date: '2099-12-27' };
  fs.writeFileSync(file, JSON.stringify([original, other]));
  const deps = { getApi, notify, tasksPath: file };
  const s = new Scheduler(deps);
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const status of ['UNPAID', 'PROCESSING', 'UNKNOWN']) s.observeOrder({ orderId: 'o1', status });
  s.observeOrder({ orderId: 'other-order', status: 'PAID' });
  assert.deepEqual(saved(), [original, other]);
  const paid = { orderId: 'o1', status: 'PAID', payment: 44000 };
  s.observeOrder(paid);
  const expected = { ...original, paymentUnknown: false, message: '查单确认已支付，实付 ¥440' };
  assert.deepEqual(saved(), [expected, other]);
  const recovered = new Scheduler(deps);
  assert.deepEqual(recovered.view(), [expected, other]);
  const saves = ctx.mock.method(fs, 'renameSync');
  recovered.observeOrder(paid);
  recovered.observeOrder({ orderId: 'o1', status: 'UNPAID' });
  assert.equal(saves.mock.callCount(), 0);
  assert.deepEqual(saved(), [expected, other]);
  assert.throws(() => recovered.create(input({ date: original.date, confirm: true, accountKey: 'first' })), /已有/);
  assert.throws(() => recovered.remove(other.id), /结果未知/);
  recovered.remove(original.id);
  assert.equal(saved()[0].hidden, true);
  recovered.observeOrder({ ...paid, refundStatus: 'FULLY' });
  assert.deepEqual(saved(), [other], '隐藏的订单全额退款后仍按原规则解除同日保护');
  assert.deepEqual(seen.calls, []);
});

test('同步已支付结果落盘失败时保留待核对状态，下次查单能够重新保存', ctx => {
  const file = tasksFile();
  const { getApi, notify } = fakeDeps();
  const task = { ...input(), id: 'paid', createdAt: 1, status: 'success', attempts: 1,
    orderId: 'o1', paymentUnknown: true, message: '支付待核对', logs: [{ at: 1, text: '支付超时' }] };
  fs.writeFileSync(file, JSON.stringify([task]));
  const s = new Scheduler({ getApi, notify, tasksPath: file });
  const paid = { orderId: 'o1', status: 'PAID' };
  const fail = ctx.mock.method(fs, 'renameSync', () => { throw new Error('保存失败'); });
  assert.throws(() => s.observeOrder(paid), /保存失败/);
  fail.mock.restore();
  assert.deepEqual(s.list(), [task]);
  assert.throws(() => s.remove(task.id), /结果未知/);
  s.observeOrder(paid);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [{ ...task, paymentUnknown: false, message: '查单确认已支付' }]);
});

test('周六预约从整页备单到支付，超卡价只产生待付单，未知结果停止', async ctx => {
  for (const scenario of ['首选卡价', '超卡价', '两次无货后重查', '建单未知', '支付未知'] as const) {
    await ctx.test(scenario, async t => {
      const releaseAt = Date.now() + 180_000;
      const file = tasksFile();
      const saved = (): Task => JSON.parse(fs.readFileSync(file, 'utf8'))[0];
      const clock = { rtt: 12, now: () => releaseAt, waitUntil: async () => true,
        calibrate: async (n: number) => ({ offset: 0, rtt: 12, samples: n }) };
      const names = ['A1','A2','A3','A4','A5','A6','A7','A8','A9','A10','B1','B2','B3','B4','B5','B6','B7','V1','V2','V3'];
      const plan: TaskInput['plan'] = { zoneFirst: true, courtsNeeded: 1,
        windows: [['14:00','16:00'],['10:00','12:00'],['12:00','14:00'],['16:00','18:00']],
        courts: ['B7','B6','B5','B4','B3','B2','A7','A6','A5','A4','A3','A2'] };
      const submitted: [string, number][] = [];
      const pages: string[] = [];
      const stored: Record<string, unknown>[] = [];
      let paid = 0;
      let orderSavedBeforePay = false;
      let durableBeforeSubmit = true;
      const api = {
        stadiumDetail: async () => ({}),
        myInfo: async () => ({}),
        matrixPrice: async ({pageNo, pageSize}: {pageNo?: number;pageSize?:number}) => {
          const first = pageNo == null;
          pages.push(first ? 'full' : pageNo + '/' + pageSize);
          const rows = names.map(name => ({ name, capacity: 6, rowList: Array.from({ length: 8 }, (_, j) => {
            const hour = 10 + j;
            const stocked = first ? hour === 12 || hour === 13 || name === 'B3' || (name[0] === 'B' && hour < 12)
              : hour === 12 || hour === 13;
            return { ...records[0].rowList[0], startTime: hour + ':00', endTime: (hour + 1) + ':00',
              inSell: first ? 'NO_AVALIABLE_FOR_SALE' : 'AVALIABLE_FOR_SALE',
              inventory: Number(stocked), reserveId: name + '-' + hour, price: 12500, originPrice: 12500 };
          }) }));
          return { records: first ? rows : rows.slice(pageNo * pageSize!, (pageNo + 1) * pageSize!) };
        },
        optimumDiscount: async () => ({ originPrice: 25000, discountedPrice: scenario === '超卡价' ? 22001 : 22000,
          discountItems: [{ discountType: 'CARDS', code: 'test' }] }),
        createOrder: async ({data}: { data: { payment:number;reserveItems:string } }) => {
          durableBeforeSubmit &&= Boolean(saved().creatingAt);
          submitted.push([JSON.parse(data.reserveItems).map((item: any) => item.reserveId).join('/'), data.payment]);
          if (scenario === '建单未知') throw new Error('timeout');
          if (scenario === '两次无货后重查' && submitted.length <= 2) {
            throw new MtopError('无货', 'test', ['FAIL_BIZ_PIECE_INVENTORY_NONE']);
          }
          return { order: { orderId: 'mock-order', price: 25000, payment: 0, status: 'UNPAID', companyId: 1 } };
        },
        startCardPay: async () => {
          paid++;
          orderSavedBeforePay = saved().orderId === 'mock-order';
          if (scenario === '支付未知') throw new Error('timeout');
          return { status: 'PAID', payment: 22000 };
        },
      } as unknown as Api;
      const scheduler = new Scheduler({
        getApi: () => ({ api, config: { ...config, cardPay: true }, accountKey: async () => 'same' }),
        tasksPath: file, clock, keepWarm: () => {}, notify: () => {}, recordOrder: o => stored.push(o),
      });
      t.mock.method(scheduler as any, 'sleepUntil', async () => true);
      const task = scheduler.create(input({ releaseAt, date: '2099-12-19', plan, confirm: true, fast: true, maxPrice: 25000,
        cardPay: true, allowFullPrice: true, maxCardPayment: 22000, accountKey: 'same' }));
      await until(() => task.status === 'success' || task.status === 'failed');
      assert.equal(durableBeforeSubmit, true);
      const refresh = scenario === '两次无货后重查';
      assert.deepEqual(pages, refresh ? ['full','0/7','1/9'] : ['full']);
      assert.deepEqual(submitted, refresh ?
        [['B3-14/B3-15',22000], ['B7-10/B7-11',22000], ['B7-12/B7-13',22000]] :
        [['B3-14/B3-15', scenario === '超卡价' ? 25000 : 22000]]);
      assert.equal(paid, scenario === '超卡价' || scenario === '建单未知' ? 0 : 1);
      if (paid) assert.equal(orderSavedBeforePay, true);
      if (scenario === '建单未知') {
        assert.equal(task.status, 'failed');
        assert.match(task.message ?? '', /结果未知/);
        assert.equal(stored.length, 0);
      } else {
        assert.equal(saved().status, 'success');
        assert.equal(saved().paymentUnknown, scenario === '支付未知');
        assert.deepEqual(saved().bookedWindow, refresh ? ['12:00','14:00'] : ['14:00','16:00']);
        assert.equal(stored.length, 1);
        assert.equal(stored[0].status, paid && scenario !== '支付未知' ? 'PAID' : 'UNPAID');
      }
      assert.throws(() => scheduler.create(input({ confirm:true, date:'2099-12-19', accountKey: 'same' })), /已有/);
    });
  }
});

test('周日优先合订两块，单场兜底，按实际块数执行限价与付款', async ctx => {
  for (const scene of ['双场合单','仅余一块','开售时恢复两块','双场无货后回查单场','超单场卡价','超双场卡价','双场结果未知'] as const) {
    await ctx.test(scene, async t => {
      const file = tasksFile();
      const T = Date.now() + 180000;
      const plan: TaskInput['plan'] = {
        courts: ['B7','B4','B3','A7'], courtsNeeded: 2, zoneFirst: true, allowSingleFallback: true,
        windows: [['14:00','16:00'],['10:00','12:00'],['12:00','14:00'],['16:00','18:00']],
      };
      const orders: [string, number][] = [];
      const log: Record<string, unknown>[] = [];
      const clock = { now: () => T, rtt: 25, waitUntil: async () => true,
        calibrate: async (n: number) => ({ offset: 0, rtt: 25, samples: n }) };
      let paymentCalls = 0;
      let matrixCalls = 0;
      const single = scene === '仅余一块' || scene === '超单场卡价';
      const initiallyOne = single || scene === '开售时恢复两块';
      const recheck = scene === '双场无货后回查单场';
      const api = {
        stadiumDetail: async () => ({}), myInfo: async () => ({}),
        matrixPrice: async ({ pageNo, pageSize }: {pageNo?: number;pageSize?:number}) => {
          matrixCalls++;
          const first = matrixCalls === 1;
          const data = plan.courts.map(name => ({ name, capacity:6, rowList:Array.from({length:8},(_, j)=>{
            const h = j + 10;
            const secondAvailable = first ? !initiallyOne : !single;
            const available = recheck && !first
              ? name === 'B3' && (h === 10 || h === 11)
              : (name === 'B7' || (secondAvailable && name === 'B4')) && (h === 14 || h === 15);
            return { ...records[0].rowList[0], startTime:h+':00',endTime:(h+1)+':00',
              inSell:first?'NO_AVALIABLE_FOR_SALE':'AVALIABLE_FOR_SALE', reserveId:name+'-'+h,
              price:12500, originPrice:12500, inventory:Number(available) };
          }) }));
          return {records:pageNo === undefined ? data : data.slice(pageNo*pageSize!, (pageNo+1)*pageSize!)};
        },
        optimumDiscount: async ({originalPrice}: {originalPrice:number}) => ({
          originPrice:originalPrice,discountedPrice:originalPrice===50000 ?
            (scene==='超双场卡价' ? 44001 : 44000) : (scene==='超单场卡价' ? 22001 : 22000),
          discountItems:[{discountType:'CARDS',code:'test'}],
        }),
        createOrder: async ({data}: {data:{reserveItems:string;payment:number;totalAmount:number}}) => {
          orders.push([JSON.parse(data.reserveItems).map((c:any)=>c.reserveId).join('/'),data.payment]);
          if (scene==='双场结果未知') throw new Error('timeout');
          if (recheck && orders.length===1) throw new MtopError('无库存','test',['FAIL_BIZ_PIECE_INVENTORY_NONE']);
          return {order:{orderId:'order',price:data.totalAmount,status:'UNPAID',companyId:1,payment:0}};
        },
        startCardPay: async () => { paymentCalls++; return {status:'PAID',payment:orders.at(-1)![1]}; },
      } as unknown as Api;
      const s = new Scheduler({tasksPath:file,clock,notify:()=>{},keepWarm:()=>{},
        getApi:()=>({api,config:{...config,cardPay:true},accountKey:async ()=>'same'}),recordOrder:o=>log.push(o)});
      t.mock.method(s as any,'sleepUntil',async ()=>true);
      const task = s.create(input({date:'2099-12-20',plan,confirm:true,releaseAt:T,fast:true,accountKey:'same',
        cardPay:true,maxPrice:50000,maxCardPayment:44000,allowFullPrice:true}));
      const started = task.logs.some(l => l.text.includes('准点狙击'));
      if (!started) s.cancel(task.id);
      assert.ok(started, '两块优先的任务应走准点备单');
      await until(()=>['failed','success'].includes(task.status));
      const expected: [string,number][] = single ? [['B7-14/B7-15',scene==='超单场卡价'?25000:22000]]
        : [['B7-14/B7-15/B4-14/B4-15',scene==='超双场卡价'?50000:44000]];
      if (recheck) expected.push(['B3-10/B3-11',22000]);
      assert.deepEqual(orders,expected);
      assert.equal(matrixCalls, recheck || initiallyOne ? 2 : 1);
      const unknown = scene==='双场结果未知';
      assert.equal(paymentCalls,unknown || scene.startsWith('超') ? 0:1);
      assert.equal(task.status,unknown?'failed':'success');
      assert.equal(log.length,unknown?0:1);
      if (!unknown) {
        const booked = recheck ? ['B3'] : single ? ['B7'] : ['B7','B4'];
        assert.deepEqual(log[0].courts,booked);
        assert.equal(task.bookedCourt,booked.join('/'));
        assert.deepEqual(task.bookedWindow,recheck?['10:00','12:00']:['14:00','16:00']);
      }
    });
  }
});

test('已挂单场原位升级时校验账号、保存失败回滚、只唤醒原来的一个双场合单任务', async ctx => {
  const T = Date.now() + 600000;
  const file = tasksFile();
  const plan: TaskInput['plan'] = {
    courts: ['B7', 'B4'], zoneFirst: true, courtsNeeded: 1,
    windows: [['14:00','16:00'], ['10:00','12:00'], ['12:00','14:00'], ['16:00','18:00']],
  };
  const resume = Promise.withResolvers<void>();
  const orders: number[] = [];
  const data = plan.courts.map(name => ({ name, capacity: 6, rowList: [14,15].map(h => ({
    ...records[0].rowList[0], startTime: h+':00', endTime: (h+1)+':00', inSell:'NO_AVALIABLE_FOR_SALE',
    reserveId:name+'-'+h, price:12500, originPrice:12500,
  })) }));
  const api = {
    matrixPrice: async () => ({ records: data }), stadiumDetail: async () => ({}), myInfo: async () => ({}),
    createOrder: async ({data}: {data:{totalAmount:number}}) => {
      orders.push(data.totalAmount);
      return { order:{orderId:'mock',price:data.totalAmount,status:'UNPAID'} };
    },
  } as unknown as Api;
  const clock = { now: () => T, rtt: 15, waitUntil: async () => true,
    calibrate: async (n: number) => ({ offset: 0, rtt: 15, samples: n }) };
  const s = new Scheduler({ getApi:()=>({api,config,accountKey:async ()=>'same'}), tasksPath:file,
    clock, notify:()=>{}, keepWarm:()=>{}, recordOrder:()=>{} });
  ctx.mock.method(s as any, 'sleepUntil', async () => { await resume.promise; return true; });
  const original = input({ plan, date:'2099-12-20', accountKey:'same', releaseAt:T, fast:true, confirm:true, maxPrice:25000 });
  const t = s.create(original);
  const change = { ...original, plan: { ...plan, courtsNeeded:2, allowSingleFallback:true }, maxPrice:50000, allowFullPrice:true };
  assert.throws(()=>s.upgradeWaiting(t.id,{...change,accountKey:'other'}));
  const fail = ctx.mock.method(s as any,'save',()=>{throw new Error('disk error');});
  assert.throws(()=>s.upgradeWaiting(t.id,change),/disk error/);
  fail.mock.restore();
  assert.equal(t.plan.courtsNeeded,1);
  assert.equal(t.maxPrice,25000);
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8'))[0].plan.courtsNeeded,1);
  s.upgradeWaiting(t.id, change);
  resume.resolve();
  await until(()=>t.status==='success'||t.status==='failed');
  assert.deepEqual(orders,[50000]);
  assert.equal(t.bookedCourt,'B7/B4');
  assert.equal(s.list().length,1);
});

test('指定组合允许单场时，轮询和截止提示不要求凑够双场', async () => {
  const plan: TaskInput['plan'] = {
    courts: ['B7', 'B4'], courtsNeeded: 2, zoneFirst: true, windows: [['14:00','16:00'], ['10:00','12:00']],
    choices: [
      { window: ['14:00','16:00'], courts: ['B7'] },
      { window: ['10:00','12:00'], courts: ['B7','B4'] },
    ],
  };
  const empty = plan.courts.map(name => ({ ...records[0], name }));
  const { getApi, notify } = fakeDeps({ matrixPrice: () => ({ records: empty }) });
  const s = new Scheduler({ getApi, notify, tasksPath: tasksFile() });
  const task = s.create(input({ plan, releaseAt: Date.now(), intervalMs: 1, timeoutMs: 350 }));
  await until(() => task.status === 'failed');
  assert.match(task.message ?? '', /没抢到符合条件的场地/);
  assert.ok(task.logs.some(l => /第 20 次轮询/.test(l.text)));
  assert.ok(task.logs.every(l => !l.text.includes('凑够')));
});

test('首发写完后才预取，准点重试共享预取，明确拒单时只消费一次合格快照', async ctx => {
  for (const scene of ['命中', '已过期', '还在查', '首发成功', '首发未知', '未写完', '已有本人订单', '二次无货',
    '未开售后无货', '未开售后锁失败', '重试前的快照晚到', '重试成功', '重试未知']) {
    await ctx.test(scene, async t => {
      const retry = scene.startsWith('未开售后') || scene.startsWith('重试');
      const window: [string,string] = ['14:00','18:00'];
      const plan: TaskInput['plan'] = {
        courts: ['B7','B4'], windows: [window], zoneFirst: true, courtsNeeded: 1,
        choices: ['B7','B4'].map(c => ({ window, courts: [c] })),
      };
      const releaseAt = Date.now() + 180000;
      // 首发、预取和重试共用只向前走的模拟时间，避免落盘耗时让首发时间晚于预取。
      let elapsed = 0;
      const clock = { rtt: 12, now: () => releaseAt + elapsed,
        waitUntil: async () => true, calibrate: async (n: number) => ({ offset: 0, rtt: 12, samples: n }) };
      const events: string[] = [];
      const orders: string[] = [];
      const matrix = (open: boolean) => ({ records: plan.courts.map(name => ({
        name, capacity: 6, rowList: [14,15,16,17].map(h => ({
          ...records[0].rowList[0], startTime:h+':00', endTime:(h+1)+':00', price:12500,
          inSell: open ? 'AVALIABLE_FOR_SALE' : 'NO_AVALIABLE_FOR_SALE',
          inventory: Number(!open || name === 'B4'), reserveId: name + '-' + h,
        })),
      })) });
      const prefetch = Promise.withResolvers<ReturnType<typeof matrix>>();
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      let signal: AbortSignal | undefined;
      const api = {
        stadiumDetail: async () => ({}), myInfo: async () => ({}),
        matrixPrice: async () => { if (orders.length) events.push('重查'); return matrix(!!orders.length); },
        optimumDiscount: async () => {
          if (orders.length) events.push('另询价');
          return { originPrice:50000, discountedPrice:44000, discountItems:[{discountType:'CARDS',code:'mock-card'}] };
        },
        createOrder: async ({data}: {data:{reserveItems:string}}) => {
          orders.push(JSON.parse(data.reserveItems)[0].reserveId);
          if (orders.length === 1) {
            events.push('首发');
            await first.promise;
            if (scene === '首发未知') throw Error('timeout');
            if (retry) throw new MtopError('未开售', 'mock', ['FAIL_BIZ_NOT_ON_SALE']);
          }
          if (retry && orders.length === 2) {
            await second.promise;
            if (scene === '重试未知') throw Error('timeout');
            if (scene === '未开售后锁失败') throw new MtopError('锁失败', 'mock', ['FAIL_BIZ_PIECE_LOCKED']);
            if (scene !== '重试成功') throw new MtopError('无货', 'mock', ['FAIL_BIZ_PIECE_INVENTORY_NONE']);
          }
          if ((orders.length === 1 && scene !== '首发成功') || (scene === '二次无货' && orders.length === 2)) {
            throw new MtopError('无货','mock',['FAIL_BIZ_PIECE_INVENTORY_NONE']);
          }
          return {order:{orderId:'mock',price:50000,status:'UNPAID',companyId:1}};
        },
        startCardPay: async () => { events.push('扣卡'); return {status:'PAID', payment:44000}; },
      } as unknown as Api;
      let written: (() => void) | undefined;
      const file = tasksFile();
      const s = new Scheduler({ getApi: (_observe, _sample, onOrderSent) => {
        if (onOrderSent) written = () => onOrderSent(async (_params, abort) => {
          signal = abort;
          events.push('预取');
          return prefetch.promise;
        });
        return { api, config: {...config,cardPay:true}, accountKey:async ()=>'same' };
      }, tasksPath:file, replayDir:path.dirname(file), clock, recordOrder:()=>{}, keepWarm:()=>{}, notify:()=>{} });
      t.mock.method(s as any, 'sleepUntil', async () => true);
      const task = s.create(input({plan, releaseAt, date:'2099-12-20',confirm:true,fast:true,accountKey:'same',
        maxPrice:50000,maxCardPayment:44000,cardPay:true,allowFullPrice:true}));
      await until(() => orders.length === 1);
      assert.deepEqual(events,['首发']);
      if (scene !== '未写完') {
        assert.ok(written);
        written();
        if (retry) {
          if (scene === '重试前的快照晚到') {
            elapsed = 100;
            await until(() => !!signal);
            elapsed += 10;
          }
          first.resolve();
          await until(() => orders.length === 2);
          assert.deepEqual(orders, ['B7-14', 'B7-14']);
          assert.equal(signal?.aborted ?? false, false);
        }
        if (!signal) elapsed = 100;
        await until(() => !!signal);
      }
      if (!['还在查','首发成功','首发未知','重试成功','重试未知'].includes(scene)) {
        const next = matrix(true);
        if (scene === '已有本人订单') next.records[0].rowList[0].curUserOrder = true;
        prefetch.resolve(next);
        await new Promise(r => setImmediate(r));
      }
      if (scene === '已过期') elapsed = 1500;
      assert.deepEqual(orders, retry ? ['B7-14','B7-14'] : ['B7-14']);
      if (retry) second.resolve();
      else first.resolve();
      await until(() => task.status === 'success' || task.status === 'failed');
      if (signal) assert.equal(signal.aborted, true);
      prefetch.resolve(matrix(true));
      const stop = scene === '首发未知' || scene === '重试未知' || scene === '已有本人订单';
      assert.equal(task.status, stop ? 'failed' : 'success');
      const expected = retry ? ['B7-14','B7-14'] : ['B7-14'];
      if (!stop && scene !== '首发成功' && scene !== '重试成功') expected.push('B4-14');
      if (scene === '二次无货') expected.push('B4-14');
      assert.deepEqual(orders, expected);
      assert.equal(events.filter(e => e === '预取').length, scene === '未写完' ? 0 : 1);
      assert.equal(events.filter(e => e === '重查').length, ['还在查','已过期','未写完','二次无货','重试前的快照晚到'].includes(scene) ? 1 : 0);
      assert.equal(events.includes('另询价'), false);
      assert.equal(events.filter(e => e === '扣卡').length, stop ? 0 : 1);
      if (scene === '命中' || scene === '还在查' || scene === '未开售后无货') {
        const replay = path.join(path.dirname(file), task.date + '-' + task.id + '.md');
        await until(() => fs.existsSync(replay) && fs.readFileSync(replay, 'utf8').includes('复用备单卡价'));
        const report = fs.readFileSync(replay, 'utf8');
        if (scene !== '还在查') {
          assert.match(report, /采用预取库存/);
          if (retry) assert.match(report, /第 2 发无货/);
          assert.doesNotMatch(report, /无货后重查|查询实时库存/);
        } else assert.match(report, /预取未命中，实时重查/);
      }
    });
  }
});

test('捡漏、只探路、普通轮询和固定多场不接入建单预取', async () => {
  const base = { releaseAt: Date.now(), confirm: true, fast: true, accountKey: 'same' };
  for (const request of [watchInput(base), input({...base, confirm:false}), input({...base, fast:false}),
    input({...base, plan:{...config.plan, courts:['B7','B6'], courtsNeeded:2}})]) {
    const { getApi, notify, seen } = fakeDeps({ matrixPrice: () => ({ records: notBookable }) });
    let attached = false;
    const s = new Scheduler({ watchSlowIntervalMs: 0, tasksPath: tasksFile(), notify, getApi: (_observe, _sample, onOrderSent) => {
      attached ||= !!onOrderSent;
      return { ...getApi(), accountKey: async () => 'same' };
    } });
    const task = s.create(request);
    await until(() => seen.calls.includes('matrixPrice'));
    s.cancel(task.id);
    assert.equal(attached, false);
  }
});

test('任务上的首发提前量优先于全局配置，未设置时沿用全局', async ctx => {
  for (const [margin, expected] of [[-185, -202], [undefined, -57]] as const) {
    await ctx.test(String(margin ?? '全局'), async t => {
      const releaseAt = Date.now() + 180_000;
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: releaseAt - 180_000 });
      const advance = async (ms = 0) => {
        t.mock.timers.tick(ms);
        await new Promise(resolve => setImmediate(resolve));
      };
      const sent: number[] = [];
      const api = {
        stadiumDetail: async () => ({}), myInfo: async () => ({}),
        matrixPrice: async () => ({ records: [{ name:'B3', capacity:6, rowList:[{ ...records[0].rowList[0],
          startTime:'20:00', endTime:'22:00', reserveId:'B3', price:25000, originPrice:25000, inSell:'NO_AVALIABLE_FOR_SALE' }] }] }),
        optimumDiscount: async () => ({ originPrice:25000, discountedPrice:22000, discountItems:[{discountType:'CARDS', code:'card'}] }),
        createOrder: async () => {
          sent.push(Date.now() - releaseAt);
          return {order:{orderId:'test',price:25000,status:'UNPAID',companyId:1}};
        },
        startCardPay: async () => ({status:'PAID',payment:22000}),
      } as unknown as Api;
      const clock = { rtt: 34, now: Date.now, calibrate: async (n: number) => ({offset:0,rtt:34,samples:n}),
        waitUntil: async (target: number, alive: () => boolean) => {
          await new Promise(r => setTimeout(r, target - Date.now()));
          return alive();
        } };
      const s = new Scheduler({ tasksPath:tasksFile(), clock, notify:()=>{}, keepWarm:()=>{}, recordOrder:()=>{},
        getApi: () => ({ api, config:{...config,cardPay:true,snipeMarginMs:-40}, accountKey:async ()=>'same' }) });
      t.mock.method(s as any, 'sleepUntil', async () => true);
      const task = s.create(input({ plan:{ courts:['B3'], windows:[['20:00','22:00']], courtsNeeded:1 }, releaseAt,
        date:'2099-12-23', confirm:true, fast:true, accountKey:'same', cardPay:true, maxPrice:25000, maxCardPayment:22000,
        allowFullPrice:false, snipeMarginMs:margin }));
      assert.equal(task.logs[0].text.includes('首发提前量 -185ms'), margin !== undefined);
      await advance();
      await advance(180_000 + expected - 1);
      assert.deepEqual(sent, []);
      await advance(1);
      assert.deepEqual(sent, [expected]);
      assert.ok(task.logs.some(l => l.text.includes(`预计开售前 ${-(margin ?? -40)}.0ms 到达`)));
    });
  }
});

test('开售前库存复核只选原备单，独立读不改变首发时刻', async ctx => {
  for (const [scene, expected] of [
    ['有货', 'B3'], ['无货', 'B6'], ['锁定', 'B6'], ['备选标识变化', 'A4'], ['备选超卡价', 'A4'],
    ['缺场', 'B3'], ['缺时段', 'B3'], ['库存不明', 'B3'], ['查询失败', 'B3'], ['全部无货', '重查'],
    ['刚好截止', 'B3'], ['截止前一毫秒', 'B6'], ['复核前取消', '停止'],
    ['逾期返回', 'B3'], ['一直未返回', 'B3'], ['已有本人订单', '停止'], ['取消', '停止'],
  ]) {
    await ctx.test(scene, async t => {
      const releaseAt = Date.now() + 180_000;
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: releaseAt - 180_000 });
      const advance = async (ms = 0) => {
        t.mock.timers.tick(ms);
        await new Promise(resolve => setImmediate(resolve));
      };
      const plan: TaskInput['plan'] = { courts: ['B3','B6','A4'], windows: [['20:00','22:00']], courtsNeeded: 1 };
      const matrix = (): MatrixCourt[] => plan.courts.map(name => ({
        name, capacity: 6, rowList: [{ ...records[0].rowList[0], startTime:'20:00', endTime:'22:00',
          reserveId:name, price:25000, originPrice:25000, inSell:'NO_AVALIABLE_FOR_SALE' }],
      }));
      const next = matrix();
      if (scene !== '有货') next[0].rowList[0].inventory = 0;
      if (scene === '锁定') Object.assign(next[0].rowList[0], { inventory:1, lock:true });
      if (scene === '已有本人订单') next[0].rowList[0].curUserOrder = { orderId:'existing' };
      if (scene === '备选标识变化') next[1].rowList[0].reserveId = 'changed';
      if (scene === '缺场') next.pop();
      if (scene === '缺时段') next[2].rowList = [];
      if (scene === '库存不明') next[2].rowList[0].inventory = -1;
      if (scene === '全部无货') next.forEach(c => { c.rowList[0].inventory = 0; });
      const response = Promise.withResolvers<{records: MatrixCourt[]}>();
      const sent: unknown[] = [];
      const queries: number[] = [];
      let signal: AbortSignal | undefined;
      let quotes = 0, reads = 0, payments = 0;
      const api = {
        stadiumDetail: async () => ({}), myInfo: async () => ({}),
        matrixPrice: async () => { reads++; return { records: reads === 1 ? matrix() : next }; },
        optimumDiscount: async () => {
          const over = ++quotes === 2 && scene === '备选超卡价';
          return { originPrice:25000, discountedPrice:over ? 22001 : 22000, discountItems:[{discountType:'CARDS', code:'card'}] };
        },
        createOrder: async ({data}: {data:{reserveItems:string;payment:number}}) => {
          sent.push([Date.now() - releaseAt, JSON.parse(data.reserveItems)[0].reserveId, data.payment]);
          return {order:{orderId:'test',price:25000,status:'UNPAID',companyId:1}};
        },
        startCardPay: async () => { payments++; return {status:'PAID',payment:22000}; },
      } as unknown as Api;
      const clock = { rtt: 34, now: Date.now, calibrate: async (n: number) => ({offset:0,rtt:34,samples:n}),
        waitUntil: async (target: number, alive: () => boolean) => {
          await new Promise(r => setTimeout(r, target - Date.now()));
          return alive();
        } };
      const s = new Scheduler({ tasksPath:tasksFile(), clock, notify:()=>{}, keepWarm:()=>{}, recordOrder:()=>{},
        getApi: () => ({ api, config:{...config,cardPay:true,snipeMarginMs:-40}, accountKey:async ()=>'same',
          readInventory: async (_params: unknown, abort: AbortSignal) => {
            signal = abort;
            queries.push(Date.now() - releaseAt);
            if (scene === '查询失败') throw Error('network');
            return response.promise;
          },
        }) });
      t.mock.method(s as any, 'sleepUntil', async () => true);
      const task = s.create(input({ plan, releaseAt, date:'2099-12-23', confirm:true, fast:true,
        accountKey:'same', cardPay:true, maxPrice:25000, maxCardPayment:22000, allowFullPrice:false }));
      await advance();
      await advance(169_999);
      assert.deepEqual(queries, []);
      if (scene === '复核前取消') {
        s.cancel(task.id);
        await advance(10_000);
        assert.deepEqual(queries, []);
        assert.deepEqual(sent, []);
        return;
      }
      await advance(1);
      assert.deepEqual(queries, [-10_000]);
      if (scene === '取消') s.cancel(task.id);
      const slow = scene === '逾期返回' || scene === '一直未返回';
      const latency = scene === '刚好截止' ? 5000 : scene === '截止前一毫秒' ? 4999 : 0;
      await advance(latency);
      if (!slow) response.resolve({records:next});
      await advance();
      await advance(5000 - latency);
      if (slow) assert.equal(signal?.aborted, true);
      if (scene === '逾期返回') response.resolve({records:next});
      await advance(4942);
      assert.deepEqual(sent, []);
      await advance(1);
      if (expected === '重查') {
        assert.deepEqual(sent, []);
        assert.equal(reads, 2);
        assert.equal(payments, 0);
        s.cancel(task.id);
        return;
      }
      assert.deepEqual(sent, expected === '停止' ? [] : [[-57, expected, 22000]]);
      assert.equal(payments, expected === '停止' ? 0 : 1);
      assert.equal(reads, 1);
      assert.equal(quotes, 3);
      assert.equal(queries.length, 1);
      assert.equal(task.status, scene === '取消' ? 'cancelled' : expected === '停止' ? 'failed' : 'success');
    });
  }
});

test('普通单场和优先双场均在首发写完后才预取，准点与轮询拒单后串行换场', async ctx => {
  for (const scene of ['单场锁失败后换场', '单场唯一备单无货', '双场换双场再回退单场']) {
    await ctx.test(scene, async t => {
      const flex = scene === '双场换双场再回退单场';
      const releaseAt = Date.now() + 180000;
      t.mock.timers.enable({ apis: ['Date','setTimeout'], now: releaseAt - 180000 });
      const advance = async (ms = 0) => {
        t.mock.timers.tick(ms);
        await new Promise(resolve => setImmediate(resolve));
      };
      const plan: TaskInput['plan'] = {
        courts: ['B7','B6','B5'], windows: flex ? [['14:00','16:00']] : [['20:00','22:00']],
        courtsNeeded: flex ? 2 : 1, zoneFirst: flex, allowSingleFallback: flex,
      };
      const matrix = (round: number) => ({ records: plan.courts.map((name, i) => ({
        name, capacity: 6, rowList: (flex ? [14,15] : [20]).map(h => ({
          ...records[0].rowList[0], reserveId: name + '-' + h, price: flex ? 12500 : 25000,
          startTime: h + ':00', endTime: (h + (flex ? 1 : 2)) + ':00',
          inventory: Number(!round && scene === '单场唯一备单无货' ? i === 0 : i >= round),
          inSell: round ? 'AVALIABLE_FOR_SALE' : 'NO_AVALIABLE_FOR_SALE',
        })),
      })) });
      const events: string[] = [];
      const replies = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let written: (() => void) | undefined;
      let orders = 0;
      const api = {
        stadiumDetail: async () => ({}), myInfo: async () => ({}),
        matrixPrice: async () => { events.push('查库存'); return matrix(orders); },
        optimumDiscount: async ({ originalPrice }: {originalPrice: number}) => ({
          originPrice: originalPrice, discountedPrice: originalPrice * 0.88, discountItems: [{ discountType:'CARDS', code:'test' }],
        }),
        createOrder: async ({ data }: {data: {reserveItems:string; payment:number}}) => {
          const items = JSON.parse(data.reserveItems);
          events.push(items.map((c: {reserveId:string}) => c.reserveId).join('/') + ' ' + data.payment);
          const n = orders++;
          if (n < replies.length) {
            await replies[n].promise;
            throw new MtopError('拒单','test',[scene === '单场锁失败后换场'
              ? 'FAIL_BIZ_PIECE_USER_RESERVE_LOCK_FAILED' : 'FAIL_BIZ_PIECE_INVENTORY_NONE']);
          }
          return {order:{orderId:'test',price:25000,status:'UNPAID',companyId:1}};
        },
        startCardPay: async () => { events.push('扣卡'); return {status:'PAID',payment:22000}; },
      } as unknown as Api;
      const clock = { now: Date.now, rtt: 12, calibrate: async (n:number) => ({offset:0,rtt:12,samples:n}),
        waitUntil: async () => { t.mock.timers.tick(180000); return true; } };
      const s = new Scheduler({ tasksPath:tasksFile(), clock, keepWarm:()=>{}, notify:()=>{}, recordOrder:()=>{},
        getApi: (_observe, _sample, onOrderSent) => {
          written = onOrderSent && (() => onOrderSent(async () => { events.push('预取'); return matrix(orders); }));
          return {api, config:{...config,cardPay:true}, accountKey:async ()=>'same'};
        } });
      t.mock.method(s as any, 'sleepUntil', async () => true);
      const task = s.create(input({plan, releaseAt, date:'2099-12-20', confirm:true, fast:true, accountKey:'same',
        cardPay:true, maxPrice:flex ? 50000 : 25000, maxCardPayment:flex ? 44000 : 22000, allowFullPrice:false,
        timeoutMs:120000, intervalMs:300}));
      const expected = ['查库存', flex ? 'B7-14/B7-15/B6-14/B6-15 44000' : 'B7-20 22000'];
      await advance();
      assert.deepEqual(events, expected);
      await advance(200);
      written?.();
      await advance(99);
      assert.deepEqual(events, expected);
      await advance(1);
      expected.push('预取');
      assert.deepEqual(events, expected);
      replies[0].resolve();
      await advance();
      expected.push(flex ? 'B6-14/B6-15/B5-14/B5-15 44000' : 'B6-20 22000');
      assert.deepEqual(events, expected);
      written?.();
      await advance(600);
      expected.push('预取');
      assert.deepEqual(events, expected);
      replies[1].resolve();
      await advance();
      assert.deepEqual(events, [...expected, flex ? 'B5-14/B5-15 22000' : 'B5-20 22000', '扣卡']);
      assert.equal(task.status, 'success');
    });
  }
});

test('开售十五秒内连遇无货，轮询也只用本次建单发出后的新快照立即换场', async ctx => {
  for (const [end, b7At, b4At] of [
    ['成功', 150, 1150], ['结果未知', 150, 1150], ['预取未返回', 150, 1150],
    ['第二笔慢回复', 4625, 9747], ['五秒后发出轮询建单', 6000, 14999], ['十五秒边界', 150, 15000],
  ] as const) {
    await ctx.test(end, async t => {
      const releaseAt = Date.now() + 180000;
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: releaseAt - 180000 });
      const advance = async (ms = 0) => {
        t.mock.timers.tick(ms);
        await new Promise(resolve => setImmediate(resolve));
      };
      const plan: TaskInput['plan'] = {
        courts: ['B7','B4'], windows: [['14:00','18:00'], ['14:00','16:00']], zoneFirst: true, courtsNeeded: 1,
        choices: [
          { courts: ['B7'], window: ['14:00','18:00'] }, { courts: ['B4'], window: ['14:00','18:00'] },
          { courts: ['B7'], window: ['14:00','16:00'] },
        ],
      };
      const matrix = (round: number) => ({ records: plan.courts.map(name => ({
        name, capacity: 6, rowList: [14,15,16,17].map(h => ({
          ...records[0].rowList[0], startTime:h+':00', endTime:(h+1)+':00', price:12500, reserveId:name+'-'+h,
          inSell: round ? 'AVALIABLE_FOR_SALE' : 'NO_AVALIABLE_FOR_SALE',
          inventory: Number(!round || (round === 1 ? name === 'B4' : name === 'B7' && h < 16)),
        })),
      })) });
      const b7 = Promise.withResolvers<void>();
      const b4 = Promise.withResolvers<void>();
      const signals: AbortSignal[] = [];
      const events: string[] = [];
      let written: (() => void) | undefined;
      let orders = 0;
      const api = {
        stadiumDetail: async () => ({}), myInfo: async () => ({}),
        matrixPrice: async () => { if (orders) events.push('另查库存'); return matrix(orders ? 2 : 0); },
        optimumDiscount: async ({originalPrice}: {originalPrice:number}) => {
          if (orders) events.push('另询价');
          return {originPrice:originalPrice, discountedPrice:originalPrice * 0.88, discountItems:[{discountType:'CARDS',code:'mock'}]};
        },
        createOrder: async ({data}: {data:{reserveItems:string;payment:number}}) => {
          const items = JSON.parse(data.reserveItems);
          events.push(items[0].reserveId + '–' + items.at(-1).endTime + ' ' + data.payment);
          const n = ++orders;
          written?.();
          if (n === 1) {
            throw new MtopError('未开售', 'mock', ['FAIL_BIZ_NOT_ON_SALE']);
          }
          if (n === 2 || n === 3) {
            await (n === 2 ? b7 : b4).promise;
            throw new MtopError('无货', 'mock', ['FAIL_BIZ_PIECE_INVENTORY_NONE']);
          }
          if (end === '结果未知') throw Error('timeout');
          return {order:{orderId:'mock',price:25000,status:'UNPAID',companyId:1}};
        },
        startCardPay: async () => { events.push('扣卡'); return {status:'PAID', payment:22000}; },
      } as unknown as Api;
      const clock = { rtt: 12, now: Date.now, calibrate: async (n:number) => ({offset:0,rtt:12,samples:n}),
        waitUntil: async () => { t.mock.timers.tick(180000); return true; } };
      const s = new Scheduler({ getApi: (_observe, _sample, onOrderSent) => {
        if (onOrderSent) written = () => onOrderSent(async (_params, signal) => {
          signals.push(signal);
          events.push('预取 ' + signals.length);
          if (signals.length === 2 && end === '预取未返回') {
            return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
          }
          return matrix(signals.length);
        });
        return {api,config:{...config,cardPay:true},accountKey:async ()=>'same'};
      }, clock, tasksPath:tasksFile(), recordOrder:()=>events.push('记录成交'), notify:()=>{}, keepWarm:()=>{} });
      t.mock.method(s as any, 'sleepUntil', async () => true);
      const task = s.create(input({ plan, releaseAt, date:'2099-12-20',confirm:true, fast:true,accountKey:'same',
        intervalMs:300, timeoutMs:120000, maxPrice:50000, maxCardPayment:44000,cardPay:true,allowFullPrice:true }));
      await advance();
      await advance(b7At);
      const expected = ['B7-14–18:00 44000', 'B7-14–18:00 44000', '预取 1'];
      assert.deepEqual(events, expected);
      b7.resolve();
      await advance();
      expected.push('B4-14–18:00 44000');
      assert.deepEqual(events, expected);
      await advance(b4At - b7At);
      if (end !== '十五秒边界') expected.push('预取 2');
      assert.deepEqual(events, expected);
      b4.resolve();
      await advance(); // 不推进时钟，若错误地等待下一轮 150ms，这里不会发出补单。
      if (end === '十五秒边界') {
        assert.deepEqual(events, expected);
        await advance(299);
        assert.deepEqual(events, expected);
        await advance(1);
      }
      if (end === '十五秒边界' || end === '预取未返回') expected.push('另查库存');
      expected.push('B7-14–16:00 22000');
      if (end !== '结果未知') expected.push('扣卡', '记录成交');
      assert.deepEqual(events, expected);
      assert.equal(task.status, end === '结果未知' ? 'failed' : 'success');
      if (end === '结果未知') {
        assert.match(task.message ?? '', /没拿到结果/);
        assert.ok(task.creatingAt);
        assert.equal(task.orderId, undefined);
      }
      assert.ok(signals.at(-1)?.aborted);
      await advance(3000);
      assert.deepEqual(events, expected);
    });
  }
});

test('指定方案只成交一单，下午单场四小时优先于上午双场，不按场地数减半', async ctx => {
  const afternoon: [string, string] = ['14:00','18:00'];
  const morning: [string, string] = ['10:00','12:00'];
  const plan: TaskInput['plan'] = {
    courtsNeeded: 2, zoneFirst: true, courts: ['B7','B4','B3','B2'], windows: [afternoon, morning],
    choices: [
      { window: afternoon, courts: ['B7'] }, { window: afternoon, courts: ['B4'] },
      { window: morning, courts: ['B4','B3'] }, { window: morning, courts: ['B4','B2'] },
      { window: morning, courts: ['B3','B2'] },
    ],
  };
  for (const scene of ['首选', '首选缺一格', '首选被订', '回查时场次标识变化', '首选失败回查时下午已空', '下午全无', '两次无货后重查', '超卡价', '未知']) {
    await ctx.test(scene, async t => {
      const file = tasksFile();
      const releaseAt = Date.now() + 180000;
      const orders: string[] = [];
      const afterFirst: string[] = [];
      const charged: string[] = [];
      const cardPrice = (code: string) => code === 'B4-14-new' ? 43800 : code === 'B4-14' ? 43900 : 44000;
      const events: Record<string, unknown>[] = [];
      const clock = { rtt: 15, now: () => releaseAt, waitUntil: async () => true,
        calibrate: async (n: number) => ({ offset: 0, rtt: 15, samples: n }) };
      const api = {
        stadiumDetail: async () => ({}), myInfo: async () => ({}),
        matrixPrice: async () => {
          const polling = orders.length >= 1;
          if (polling) afterFirst.push('查库存');
          return { records: plan.courts.map(name => ({
            name, capacity: 6, rowList: Array.from({length:8}, (_,i) => {
              const h = 10 + i;
              const short = h === 16 && (scene === '下午全无' ||
                (polling && (scene === '首选失败回查时下午已空' || orders.length === 2)) ||
                ((scene === '首选缺一格' || polling) && name === 'B7'));
              const changed = polling && scene === '回查时场次标识变化' && name === 'B4' && h === 14;
              return { ...records[0].rowList[0], startTime:h+':00', endTime:(h+1)+':00',
                inSell: polling ? 'AVALIABLE_FOR_SALE' : 'NO_AVALIABLE_FOR_SALE',
                inventory: Number(!short), price: 12500, originPrice: 12500, reserveId:changed ? 'B4-14-new' : name+'-'+h };
            }),
          })) };
        },
        optimumDiscount: async ({originalPrice, reserveItems}: Parameters<Api['optimumDiscount']>[0]) => {
          const code = reserveItems[0].reserveId;
          if (orders.length) afterFirst.push('询价 ' + code);
          return { originPrice:originalPrice, discountedPrice:scene==='超卡价'?44001:cardPrice(code),
            discountItems:[{discountType:'CARDS',code}] };
        },
        createOrder: async ({data}: {data:{reserveItems:string;discountItems:string;payment:number}}) => {
          if (orders.length) afterFirst.push('建单 ' + JSON.parse(data.discountItems)[0]?.code);
          orders.push(JSON.parse(data.reserveItems).map((r:any) => r.reserveId).join('/') + ':' + data.payment);
          if (scene==='未知') throw new Error('timeout');
          if ((['首选被订','回查时场次标识变化','首选失败回查时下午已空'].includes(scene) && orders.length===1) || (scene==='两次无货后重查' && orders.length<=2)) {
            throw new MtopError('无货','mock',['FAIL_BIZ_PIECE_INVENTORY_NONE']);
          }
          return {order:{orderId:'test',status:'UNPAID',price:50000,companyId:1,payment:0}};
        },
        startCardPay: async ({cardId}: {cardId:string}) => {charged.push(cardId);return {status:'PAID',payment:cardPrice(cardId)};},
      } as unknown as Api;
      const s = new Scheduler({ getApi: () => ({api,config:{...config,cardPay:true},accountKey: async ()=>'same'}),
        tasksPath: file, recordOrder: e => events.push(e), notify:()=>{}, clock, keepWarm:()=>{} });
      t.mock.method(s as any, 'sleepUntil', async () => true);
      const task = s.create(input({plan,releaseAt,date:'2099-12-20',confirm:true,fast:true,accountKey:'same',
        maxPrice:50000,maxCardPayment:44000,cardPay:true,allowFullPrice:true}));
      if (!task.logs.some(l=>l.text.includes('准点狙击'))) s.cancel(task.id);
      assert.notEqual(task.status,'cancelled','必须按指定组合准点备单');
      await until(()=>['failed','success'].includes(task.status));
      const first = 'B7-14/B7-15/B7-16/B7-17:44000';
      const next = 'B4-14/B4-15/B4-16/B4-17:43900';
      const updated = 'B4-14-new/B4-15/B4-16/B4-17:43800';
      const pair = 'B4-10/B4-11/B3-10/B3-11:44000';
      const expected: Record<string,string[]> = {
        首选:[first], 首选缺一格:[next], 首选被订:[first,next], 首选失败回查时下午已空:[first,pair], 下午全无:[pair],
        回查时场次标识变化:[first,updated],
        两次无货后重查:[first,next,pair], 超卡价:['B7-14/B7-15/B7-16/B7-17:50000'], 未知:[first],
      };
      assert.deepEqual(orders,expected[scene]);
      assert.deepEqual(charged, ['超卡价','未知'].includes(scene) ? [] : [orders.at(-1)!.split('/')[0]]);
      if (scene === '首选被订') assert.deepEqual(afterFirst, ['查库存', '建单 B4-14']);
      if (scene === '回查时场次标识变化') assert.deepEqual(afterFirst, ['查库存', '询价 B4-14-new', '建单 B4-14-new']);
      assert.equal(events.length,scene==='未知' ? 0 : 1);
      if (scene==='未知') assert.match(task.message ?? '',/未知/);
      else {
        const isMorning = orders.at(-1)===pair;
        assert.deepEqual(task.bookedWindow, isMorning ? morning : afternoon);
        assert.equal(task.bookedCourt, isMorning ? 'B4/B3' : [next,updated].includes(orders.at(-1)!) ? 'B4' : 'B7');
      }
    });
  }
});
