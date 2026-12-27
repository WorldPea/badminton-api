import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

const date = '2099-12-23';
const mobile = '13800000000';
const booking = ['book', '--date', date, '--window', '10:00-12:00', '--courts', 'B7', '--courts-needed', '1',
  '--max-price', '250', '--now', '--fast'];

/** 子进程使用临时项目真实入口。只让 HTTP 服务监听回环地址，模拟场馆、提示音和通知。 */
const offline = `
  import fs from 'node:fs';
  import http from 'node:http';
  import net from 'node:net';
  import child from 'node:child_process';
  import { syncBuiltinESMExports } from 'node:module';
  import { MtopClient } from './src/mtop.ts';
  globalThis.fetch = net.Socket.prototype.connect = () => { throw new Error('禁止联网'); };
  child.spawn = () => ({on() {}, unref() {}});
  child.execFileSync = () => {};
  syncBuiltinESMExports();
  const listen = http.Server.prototype.listen;
  http.Server.prototype.listen = function (port, host, callback) {
    this.once('listening', () => process.send('listening'));
    return listen.call(this, Number(process.env.TEST_PORT), '127.0.0.1', callback);
  };
  MtopClient.prototype.call = async name => {
    fs.appendFileSync('calls.log', name + '\\n');
    if (name.endsWith('user.my.info')) return { data: {mobile:'${mobile}'} };
    if (name.endsWith('detail')) return { data: {name:'test'} };
    if (name.endsWith('reserve.matrix.price')) return { data: {records: [{name:'B7',rowList:[{
      startTime:'10:00',endTime:'12:00',inventory:1,price:25000,commodityId:'test',pieceId:1,
      reserveId:'test',inSell:'AVALIABLE_FOR_SALE'
    }]}]}};
    if (name.endsWith('order.create')) {
      // 服务若等待在途请求收尾，收到退出信号后才让这笔请求返回超时。
      const pending = new Promise(resolve => {
        if (process.argv[1].endsWith('cli.ts')) process.once('message', resolve);
        else if (process.listenerCount('SIGTERM')) process.once('SIGTERM', () => setImmediate(resolve));
      });
      process.send('creating');
      await pending;
      throw new Error('模拟响应超时');
    }
    throw new Error('未预期的接口');
  };
`;

function setup(t: TestContext, waiting = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'court-owner-'));
  const write = (file: string, data: unknown) => fs.writeFileSync(path.join(dir, file), JSON.stringify(data));
  fs.cpSync(import.meta.dirname, path.join(dir, 'src'), { recursive: true, filter: f => !f.endsWith('.test.ts') });
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'offline.mjs'), offline);
  fs.writeFileSync(path.join(dir, 'calls.log'), '');
  write('package.json', { type: 'module' });
  write('data/credentials.json', { c: 'mock', xCentreToken: 'mock' });
  write('data/config.json', { contactMobile: mobile });
  const tasksPath = path.join(dir, 'data/tasks.json');
  if (waiting) write('data/tasks.json', [{
    id: 'pending', createdAt: 1, status: 'waiting', mobile, date, releaseAt: Date.now(), releaseText: '模拟开售',
    plan: { courts: ['B7'], courtsNeeded: 1, windows: [['10:00', '12:00']] },
    accountKey: createHash('sha256').update(mobile).digest('hex'), fast: true, confirm: true, maxPrice: 25000,
    timeoutMs: 60000, intervalMs: 300, attempts: 0, logs: [],
  }]);
  const calls = () => fs.readFileSync(path.join(dir, 'calls.log'), 'utf8');
  const children = new Set<ReturnType<typeof fork>>();
  t.after(async () => {
    await Promise.all([...children].map(async child => {
      const done = once(child, 'close');
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await done;
    }));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  function run(entry: 'server' | 'cli', args: string[], port = 0) {
    const child = fork(path.join(dir, 'src', entry + '.ts'), args, {
      cwd: dir, execArgv: ['--import', './offline.mjs'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      timeout: 10000, killSignal: 'SIGKILL',
      env: { ...process.env, TEST_PORT: String(port) },
    });
    children.add(child);
    const listening = Promise.withResolvers<boolean>();
    const creating = Promise.withResolvers<boolean>();
    child.on('message', value => {
      if (value === 'listening') listening.resolve(true);
      if (value === 'creating') creating.resolve(true);
    });
    const exit = new Promise<number | null>(resolve => child.once('close', code => {
      children.delete(child);
      listening.resolve(false);
      creating.resolve(false);
      resolve(code);
    }));
    async function expectRejected() {
      assert.equal(await Promise.race([listening.promise, creating.promise]), false, '未获执行权却已监听或建单');
      assert.ok(await exit, '应该主动以非零退出码结束');
    }
    return { child, exit, listening: listening.promise, creating: creating.promise, expectRejected };
  }
  return {
    calls, tasks: () => JSON.parse(fs.readFileSync(tasksPath, 'utf8')),
    review: (...args: string[]) => spawnSync(process.execPath, ['--import', './offline.mjs', 'src/reviewExecution.ts', ...args],
      { cwd: dir, timeout: 5000, encoding: 'utf8' }),
    server: (port = 0) => run('server', ['--port', String(port)], port),
    scheduled: () => run('cli', [...booking.filter(arg => arg !== '--now'), '--confirm']),
    cli: (confirm = true) => run('cli', confirm ? [...booking, '--confirm'] : booking),
  };
}

test('同目录不同端口并发启动，只有一个服务监听并恢复，异常退出后不能自动接管', async t => {
  const f = setup(t, true);
  const servers = [f.server(), f.server()];
  const ready = await Promise.all(servers.map(server => server.listening));
  assert.equal(ready.filter(Boolean).length, 1);
  const owner = servers[ready.indexOf(true)];
  await servers[ready.indexOf(false)].expectRejected();
  assert.ok(await owner.creating);
  assert.ok(f.tasks()[0].creatingAt);
  assert.equal(f.calls().match(/order\.create/g)?.length, 1);
  owner.child.kill('SIGKILL');
  await owner.exit;
  const before = f.tasks();
  await f.server().expectRejected();
  assert.deepEqual(f.tasks(), before);
  const report = f.review();
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /建单待核对/);
  const version = /--confirm ([a-f0-9]+)/.exec(report.stdout)?.[1];
  assert.ok(version);
  assert.equal(f.review('--confirm', version).status, 0);
  assert.deepEqual(f.tasks(), before);
  const restarted = f.server();
  assert.ok(await restarted.listening);
  assert.equal(f.tasks()[0].status, 'failed');
  assert.ok(f.tasks()[0].creatingAt);
  assert.equal(f.calls().match(/order\.create/g)?.length, 1);
});

test('命令行等待开售前先查冲突，不恢复或覆盖服务端原任务', async t => {
  const f = setup(t, true);
  const before = f.tasks();
  await f.scheduled().expectRejected();
  assert.doesNotMatch(f.calls(), /stadium\.detail|matrix\.price|order\.create/);
  assert.deepEqual(f.tasks(), before);
  const owner = f.server();
  assert.ok(await owner.creating);
  assert.equal(f.calls().match(/order\.create/g)?.length, 1);
});

test('端口已占用时不恢复任务，监听失败后可重新启动', async t => {
  const f = setup(t, true);
  const blocker = net.createServer();
  await once(blocker.listen(0, '127.0.0.1'), 'listening');
  try {
    const addr = blocker.address();
    assert.ok(addr && typeof addr === 'object');
    await f.server(addr.port).expectRejected();
    assert.equal(f.calls(), '');
    assert.equal(f.tasks()[0].status, 'waiting');
  } finally {
    blocker.close();
  }
  const next = f.server();
  assert.ok(await next.listening);
  assert.ok(await next.creating);
});

test('服务占用时命令行建单在调用场馆前失败，试算仍能查场，正常退出释放执行权', async t => {
  const f = setup(t);
  const server = f.server();
  assert.ok(await server.listening);
  await f.cli().expectRejected();
  assert.equal(f.calls(), '');
  assert.equal(await f.cli(false).exit, 0);
  assert.match(f.calls(), /reserve\.matrix\.price/);
  assert.doesNotMatch(f.calls(), /order\.create|startCardPay/);
  server.child.kill('SIGTERM');
  await server.exit;
  assert.ok(await f.server().listening);
});

test('命令行建单未决期间服务和第二个命令行不得执行，超时后不重放', async t => {
  const f = setup(t);
  const cli = f.cli();
  assert.ok(await cli.creating);
  assert.ok(f.tasks()[0].creatingAt);
  const first = f.calls();
  await f.server().expectRejected();
  await f.cli().expectRejected();
  assert.equal(f.calls(), first);
  cli.child.send('timeout');
  assert.ok(await cli.exit);
  await f.cli().expectRejected();
  assert.equal(f.calls().match(/order\.create/g)?.length, 1);
  assert.doesNotMatch(f.calls(), /startCardPay/);
});

test('服务收到退出信号时建单仍在途，后继进程不能重复建单', async t => {
  const f = setup(t, true);
  const owner = f.server();
  assert.ok(await owner.creating);
  const initial = f.tasks()[0];
  assert.ok(initial.creatingAt);
  owner.child.kill('SIGTERM');
  await owner.exit;
  assert.notEqual(owner.child.signalCode, 'SIGKILL', '服务未能从在途超时中退出');
  const [saved] = f.tasks();
  assert.equal(saved.creatingAt, initial.creatingAt);
  assert.equal(saved.orderId, undefined);
  await f.cli().expectRejected();
  assert.equal(f.calls().match(/order\.create/g)?.length, 1);
  assert.doesNotMatch(f.calls(), /startCardPay/);
});
