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
  const scheduler = new Scheduler({ getApi, notify, tasksPath: tasksFile() });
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
  const scheduler = new Scheduler({ getApi, notify, tasksPath: tasksFile() });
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
  const scheduler = new Scheduler({ getApi, notify, tasksPath: file });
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
  const scheduler = new Scheduler({ getApi, notify, tasksPath: tasksFile() });
  const task = scheduler.create(input({ releaseAt: Date.now() - 3600_000 }));

  await until(() => task.status === 'success');
  assert.match(task.message ?? '', /只探路/);
});

test('任务文件整体替换：不留临时文件，内容完整、权限 0600', () => {
  const file = tasksFile();
  const { getApi, notify } = fakeDeps();
  const scheduler = new Scheduler({ getApi, notify, tasksPath: file });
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
  const scheduler = new Scheduler({ getApi, notify, tasksPath: tasksFile() });
  const task = scheduler.create(input({ releaseAt: Date.now() + 90_000 }));

  await until(() => seen.notices.length > 0);
  assert.deepEqual(seen.notices, ['抢场预检失败']);
  assert.equal(task.status, 'waiting');
  assert.ok(task.logs.some((l) => l.text.startsWith('预检失败')));
  scheduler.cancel(task.id);
});
