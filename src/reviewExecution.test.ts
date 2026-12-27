import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-execution-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(import.meta.dirname, path.join(root, 'src'), { recursive: true, filter: file => !file.endsWith('.test.ts') });
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  const { acquireExecution } = await import(pathToFileURL(path.join(root, 'src/executionOwner.ts')).href);
  const run = (...args: string[]) => spawnSync(process.execPath, args, { cwd: root, timeout: 5000, encoding: 'utf8' });
  const interrupt = () => {
    const child = run('--input-type=module', '-e', "import {acquireExecution} from './src/executionOwner.ts'; acquireExecution('server')");
    assert.equal(child.status, 0, child.stderr);
  };
  const inspect = (...args: string[]) => run('src/reviewExecution.ts', ...args);
  const file = path.join(root, 'data/tasks.json');
  const version = () => {
    const result = inspect();
    assert.equal(result.status, 0, result.stderr);
    const value = /--confirm ([a-f0-9]+)/.exec(result.stdout)?.[1];
    assert.ok(value);
    return value;
  };
  return { acquireExecution, inspect, interrupt, version, file };
}

test('不能接管存活的进程，旧确认不能清除后继执行权', async t => {
  const f = await fixture(t);
  const owner = f.acquireExecution('server');
  assert.match(f.inspect().stderr, /运行/);
  assert.throws(() => f.acquireExecution('cli'));
  owner.release();
  f.interrupt();
  const version = f.version();
  assert.equal(f.inspect('--confirm', version).status, 0);
  f.interrupt();
  assert.equal(f.inspect('--confirm', version).status, 1);
  assert.throws(() => f.acquireExecution('cli'));
  assert.equal(f.inspect('--confirm', f.version()).status, 0);
  f.acquireExecution('cli').release();
});

test('先脱敏核对，任务变化须重新确认，不能把在途单当作待取消任务', async t => {
  const f = await fixture(t);
  f.interrupt();
  const task = {
    id: 'waiting', logs: [{ at: 1, text: 'private-log' }], status: 'waiting', createdAt: 2, confirm: true,
    date: '2099-12-21', releaseAt: Date.now() + 50000, timeoutMs: 10000, mobile: 'private-mobile', accountKey: 'private-key',
    plan: { windows: [['10:00','12:00']], courts: ['B7','B5'], courtsNeeded: 1 }, maxPrice: 23000, other: 'legacy',
  };
  const tasks = [task, { ...task, id: 'sent', status: 'running', createdAt: 1, creatingAt: 5 },
    { ...task, id: 'paid', status: 'success', createdAt: 0, orderId: 'private-number', paymentUnknown: true }];
  const save = () => fs.writeFileSync(f.file, JSON.stringify(tasks));
  save();
  const before = fs.readFileSync(f.file, 'utf8');
  const { stdout } = f.inspect();
  assert.match(stdout, /B7.*B5/);
  assert.match(stdout, /建单.*核对/);
  assert.match(stdout, /支付.*核对/);
  assert.doesNotMatch(stdout, /private-/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  const version = f.version();
  task.maxPrice = 24000;
  save();
  assert.equal(f.inspect('--confirm', version).status, 1);
  const next = f.version();
  assert.equal(f.inspect('--confirm', next, '--cancel', '2').status, 1);
  assert.equal(f.inspect('--confirm', next, '--cancel', '1').status, 0);
  const saved = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.equal(saved[0].status, 'cancelled');
  assert.equal(saved[0].other, 'legacy');
  assert.deepEqual(saved.slice(1), tasks.slice(1));
  f.acquireExecution('server').release();
});

test('核对清单注明原授权，缺订单号的支付未决和异常时限不得误报可恢复', async t => {
  const f = await fixture(t);
  f.interrupt();
  const base = {
    id: 'pair', logs: [], status: 'waiting', createdAt: 3, confirm: true, fast: true,
    date: '2099-12-21', releaseAt: Date.now() + 60000, timeoutMs: 10000, accountKey: 'private-key',
    plan: { windows: [['10:00','12:00']], courts: ['B7','A5'], courtsNeeded: 2, zoneFirst: true, allowSingleFallback: true },
    maxPrice: 50000, cardPay: true, maxCardPayment: 44000, allowFullPrice: true,
  };
  fs.writeFileSync(f.file, JSON.stringify([base, { ...base, id: 'pending', createdAt: 2, paymentUnknown: true },
    { ...base, id: 'bad-time', createdAt: 1, timeoutMs: undefined }]));
  const { stdout } = f.inspect();
  assert.match(stdout, /允许一块兜底.*分区优先.*极速.*500 元.*440 元.*可按原价/);
  assert.match(stdout, /2\. .*待核对/);
  assert.match(stdout, /3\. .*不补发/);
  assert.equal(stdout.match(/可自动建单/g)?.length, 1);
  assert.equal(f.inspect('--confirm', f.version(), '--cancel', '2').status, 1);
  assert.throws(() => f.acquireExecution('cli'));
});
