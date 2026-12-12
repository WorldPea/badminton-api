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
  const base = { ...input(), createdAt: Date.now(), attempts: 0, logs: [] };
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
