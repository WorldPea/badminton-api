import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Api, MatrixCourt } from './api.ts';
import type { AppConfig } from './config.ts';
import { LoginExpiredError } from './mtop.ts';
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
  const removed = scheduler.create(input({ confirm: true }));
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
