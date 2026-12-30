import assert from 'node:assert/strict';
import child from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { TransportRequest } from './transport.ts';

const start = Date.parse('2030-01-01T00:00:00Z');
const hour = 3600_000;
const interval = 300_000;
const expired = { ret: ['FAIL_BIZ_SESSION_EXPIRED::private-value'] };
const renew = { ret: ['FAIL_SYS_TOKEN_EXPIRED'], c: 'gateway_2' };

function job(releaseAt: number, patch: Record<string, unknown> = {}) {
  return { id: 'scheduled', status: 'waiting', mode: 'release', createdAt: start - hour, releaseAt, ...patch };
}

async function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-watch-'));
  const src = path.join(dir, 'src');
  fs.cpSync(import.meta.dirname, src, { recursive: true, filter: f => !f.endsWith('.test.ts') });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const load = (file: string) => import(pathToFileURL(path.join(src, file)).href);
  const config: typeof import('./config.ts') = await load('config.ts');
  const { mtopPool } = await load('transport.ts') as typeof import('./transport.ts');
  const notices: string[] = [], consoleLogs: string[] = [];
  const calls: string[] = [];
  const file = path.join(dir, 'data', 'token-life.log');
  const taskFile = path.join(dir, 'data', 'tasks.json');
  const tasks = (...entries: ReturnType<typeof job>[]) => fs.writeFileSync(taskFile, JSON.stringify(entries));
  const due = (after = 0) => tasks(job(Date.now() + after + 30 * 60_000));
  const lines = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [];
  const save = (session: string, time = Date.now()) =>
    config.saveCredentials({ xCentreToken: session, c: 'gateway_1', altySsoToken: '', updatedAt: new Date(time).toISOString() });
  const argv = process.argv;
  const tls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  t.after(() => {
    process.argv = argv;
    if (tls !== undefined) process.env.NODE_TLS_REJECT_UNAUTHORIZED = tls;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  t.mock.method(child, 'execFileSync', () => {});
  t.mock.method(child, 'spawn', () => ({ unref() {}, on() {} }));
  syncBuiltinESMExports();
  t.mock.method(console, 'log', (s: string) => consoleLogs.push(s));
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url.includes('user.my.info')) {
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal);
      const reply = await mtopPool.request(url, options as TransportRequest);
      return new Response(reply.text, { status: reply.status });
    }
    const body = new URLSearchParams(String(options.body));
    notices.push(body.get('title') + ' ' + body.get('desp'));
    return Response.json({ code: 0 });
  });
  config.saveConfig({ ...config.DEFAULT_CONFIG, serverChanKey: 'test' });
  const gateway = {
    mobile: '13800000000',
    reply: undefined as (() => unknown) | undefined,
  };
  t.mock.method(mtopPool, 'request', async (url: string, req: TransportRequest) => {
    const name = url.includes('stadium.detail') ? 'venue' : url.includes('user.my.info') ? 'account' : 'unexpected';
    calls.push(name + '/' + req.headers['x-centre-token']);
    const result = gateway.reply?.() ?? { ret: ['SUCCESS'], data: name === 'account' ? { mobile: gateway.mobile } : { name: '测试馆' } };
    return { status: 200, text: JSON.stringify(result), setCookies: [] };
  });
  async function tick(ms = interval) {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  }
  let runs = 0;
  async function run(...args: string[]) {
    process.argv = [process.execPath, path.join(src, 'tokenWatch.ts'), ...args];
    await import(pathToFileURL(path.join(src, 'tokenWatch.ts')).href + '?' + ++runs);
    await tick(0);
  }
  const progress = path.join(dir, 'data', 'token-observation.json');
  const state = () => JSON.parse(fs.readFileSync(progress, 'utf8'));
  async function observe(age = 0) {
    save('private-observation', Date.now() - age);
    const key = createHash('sha256').update(gateway.mobile).digest('hex');
    assert.ok(config.bindLoginAccount(config.loadCredentials()!, key));
    await run('--observe');
  }
  return { save, config, gateway, calls, notices, lines, consoleLogs, tick, run, file, taskFile, tasks, due, observe, state, progress };
}

test('无任务、已结束、已取消、即时订单和捡漏均不产生独立探测', async t => {
  const f = await fixture(t);
  await f.run();
  f.save('first', start - 7 * 24 * hour);
  await f.tick(24 * hour);
  f.tasks();
  await f.tick();
  const at = Date.now() + 31 * 60_000;
  f.tasks(...['failed', 'cancelled', 'success'].map(status => job(at, { status })),
    job(at, { immediate: true }), job(at, { orderId: 'sample' }), job(at, { creatingAt: start }),
    job(at, { mode: 'watch', status: 'running', until: at }), job(at, { mode: 'watch', loginPaused: true }));
  await f.tick();
  await f.tick(7 * 24 * hour);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.notices, []);
});

test('按开售日的前晚 22 点和提前半小时检查，同一节点合并，最后五分钟交回调度', async t => {
  const f = await fixture(t);
  const at = start + 23 * hour; // 东八区次日 07:00
  f.tasks(job(at), job(at, { id: 'two', mode: undefined }));
  f.save('first');
  await f.run();
  await f.tick(14 * hour - 1);
  assert.equal(f.calls.length, 0);
  await f.tick(1);
  assert.deepEqual(f.calls, ['venue/first', 'account/first']);
  await f.tick(8 * hour + 30 * 60_000 - 1);
  assert.equal(f.calls.length, 2);
  await f.tick(1);
  await f.tick(25 * 60_000);
  await f.tick();
  assert.deepEqual(f.calls, ['venue/first', 'account/first', 'venue/first']);
});

test('跨年按场馆时区计算，长间隔也会准时醒来，取消后不执行下一节点', async t => {
  const f = await fixture(t);
  const at = Date.parse('2030-01-01T07:00:00-05:00');
  const config = f.config.loadConfig();
  f.config.saveConfig({ ...config, release: { ...config.release, tzOffset: '-05:00' } });
  f.save('first');
  f.tasks(job(at));
  await f.run('--interval', '43200');
  assert.equal(f.calls.length, 0);
  await f.tick(3 * hour);
  assert.deepEqual(f.calls, ['venue/first', 'account/first']);
  f.tasks(job(at, { status: 'cancelled' }));
  await f.tick(8.5 * hour);
  assert.equal(f.calls.length, 2);
});

test('超过一天不提前查，且挂单后已过的晚间节点不补发', async t => {
  const f = await fixture(t);
  f.save('first');
  f.tasks(job(start + 3 * 24 * hour));
  await f.run();
  await f.tick(30 * hour);
  assert.equal(f.calls.length, 0);
  const release = Date.now() + hour;
  f.tasks(job(release, { createdAt: Date.now() }));
  await f.tick();
  assert.equal(f.calls.length, 0);
  await f.tick(25 * 60_000);
  assert.deepEqual(f.calls, ['venue/first', 'account/first']);
});

test('开抢前半小时遇到正在捡漏的任务，复用轮询并跳过额外探测', async t => {
  const f = await fixture(t);
  f.save('first');
  const release = job(start + hour / 2);
  f.tasks(release, job(start, { id:'watch', mode:'watch', status:'running', until:start + 60_000 }));
  await f.run();
  f.tasks(release);
  await f.tick();
  assert.deepEqual(f.calls, []);
});

test('临近开售新增只用挂任务核验，不补做早于创建的检查，错过多次只补最近一次', async t => {
  const f = await fixture(t);
  f.save('first');
  f.tasks(job(start + 15 * 60_000, { createdAt: start }), job(start + interval), job(start - 1));
  await f.run();
  assert.equal(f.calls.length, 0);
  const at = start + 23 * hour;
  f.tasks(job(at));
  await f.tick(22.75 * hour);
  await f.tick();
  assert.deepEqual(f.calls, ['venue/first', 'account/first']);
});

test('监控重启不重复已检查的时间点，任务文件损坏时不联网', async t => {
  const f = await fixture(t);
  f.save('first');
  f.due();
  await f.run('--max-hours', '0.01');
  await f.tick();
  assert.equal(f.calls.length, 2);
  await f.run();
  assert.equal(f.calls.length, 2);
  fs.writeFileSync(f.taskFile, '{private-invalid');
  await f.tick();
  f.tasks();
  await f.tick();
  assert.equal(f.calls.length, 2);
  assert.doesNotMatch(f.lines().join(' '), /private-/);
});

test('睡前检查遇到网络故障不改为通宵轮询，到开售前半小时正常再查', async t => {
  const f = await fixture(t);
  f.save('first');
  f.tasks(job(start + 23 * hour));
  await f.run();
  f.gateway.reply = () => { throw new Error('private-network'); };
  await f.tick(14 * hour);
  for (let i = 0; i < 5; i++) await f.tick();
  assert.deepEqual(f.calls, ['venue/first']);
  assert.equal(f.notices.length, 1);
  assert.doesNotMatch(f.notices[0], /失效|private-/);
  f.gateway.reply = undefined;
  await f.tick(8.5 * hour - 5 * interval);
  assert.match(f.lines().at(-1)!, / OK /);
});

test('检查返回前最后一项任务已取消，不再查账号或发过期通知', async t => {
  const f = await fixture(t);
  f.save('first');
  f.due();
  f.gateway.reply = () => { f.tasks(); };
  await f.run();
  assert.deepEqual(f.calls, ['venue/first']);
  f.due(interval);
  f.gateway.reply = () => { f.tasks(); return expired; };
  await f.tick();
  assert.equal(f.notices.length, 0);
});

test('失效后任务取消，即使换入新凭据也不唤醒探测', async t => {
  const f = await fixture(t);
  f.save('first');
  f.due();
  await f.run();
  f.due(interval);
  f.gateway.reply = () => expired;
  await f.tick();
  f.tasks();
  f.save('second');
  f.gateway.reply = undefined;
  await f.tick();
  assert.equal(f.calls.length, 3);
  assert.equal(f.notices.length, 1);
});

test('重启后不能把登录正常但与待抢任务不一致的账号报为可用', async t => {
  const f = await fixture(t);
  f.save('first');
  f.tasks(job(start + hour / 2, { confirm: true, accountKey: 'private-other-account' }));
  await f.run();
  assert.equal(f.lines().some(l => l.includes(' OK ')), false);
  assert.match(f.notices[0], /账号.*不一致/);
  assert.doesNotMatch(f.notices[0], /private-/);
});

test('每五分钟读本地任务，满六天只预警一次，超过七天仍能按节点探活', async t => {
  const f = await fixture(t);
  f.due();
  f.save('first');
  await f.run();
  f.due(interval);
  await f.tick(interval - 1);
  assert.equal(f.lines().length, 1);
  await f.tick(1);
  assert.equal(f.lines().length, 2);
  f.due(6 * 86400_000 - interval);
  await f.tick(6 * 86400_000 - interval);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /预警|风险/);
  let once = true;
  f.gateway.reply = () => { if (once) { once = false; return renew; } };
  f.due(interval);
  await f.tick();
  assert.equal(f.config.loadCredentials()?.c, 'gateway_2');
  f.due(25 * hour);
  await f.tick(25 * hour);
  assert.equal(f.lines().filter(l => l.includes(' OK ')).length, 5);
  assert.equal(f.calls.filter(c => c.startsWith('account')).length, 1);
  assert.equal(f.notices.length, 1);
});

test('失效后只提醒一次，等待新登录态，经场馆和原账号校验才恢复', async t => {
  const f = await fixture(t);
  f.due();
  f.save('first');
  await f.run();
  f.due(interval);
  f.gateway.reply = () => expired;
  await f.tick();
  const calls = f.calls.length;
  await f.tick();
  await f.tick();
  assert.equal(f.calls.length, calls);
  assert.equal(f.notices.length, 1);
  f.gateway.reply = undefined;
  f.save('second');
  await f.tick();
  assert.deepEqual(f.calls.slice(calls), ['venue/second', 'account/second']);
  assert.match(f.lines().at(-1)!, / OK /);
  assert.match(f.notices.at(-1)!, /恢复/);
  assert.doesNotMatch([...f.lines(), ...f.consoleLogs, ...f.notices].join(' '), /private-|13800000000/);
});

test('恢复时返回空场馆不能通知成功，下次校验通过才恢复', async t => {
  const f = await fixture(t);
  f.due();
  f.save('first');
  await f.run();
  f.due(interval);
  f.gateway.reply = () => expired;
  await f.tick();
  f.save('second');
  f.gateway.reply = () => {
    f.gateway.reply = undefined;
    return { ret: ['SUCCESS'], data: {} };
  };
  await f.tick();
  assert.equal(f.notices.length, 1);
  assert.match(f.lines().at(-1)!, / ERR /);
  await f.tick();
  assert.match(f.notices.at(-1)!, /恢复/);
});

test('新登录态恢复验证持续断网时只补查一次，不回到每五分钟联网', async t => {
  const f = await fixture(t);
  f.save('first');
  f.tasks(job(start + 23 * hour));
  await f.run();
  await f.tick(14 * hour);
  f.due(interval);
  f.gateway.reply = () => expired;
  await f.tick();
  f.tasks(job(start + 23 * hour));
  f.save('second');
  f.gateway.reply = () => { throw new Error('network'); };
  for (let i = 0; i < 6; i++) await f.tick();
  assert.equal(f.calls.filter(c => c === 'venue/second').length, 2);
  f.gateway.reply = undefined;
  await f.tick(8.5 * hour - 7 * interval);
  assert.match(f.notices.at(-1)!, /恢复/);
});

test('换会话后失效提醒按新会话观察时长计算，预警不当作过期', async t => {
  const f = await fixture(t);
  f.due();
  f.save('first', start - 7 * 86_400_000);
  await f.run();
  assert.match(f.notices[0], /预警/);
  f.save('second');
  f.due(interval);
  await f.tick();
  assert.equal(f.notices.length, 1);
  f.gateway.reply = () => expired;
  f.due(3300_000);
  await f.tick(3300_000);
  assert.match(f.notices.at(-1)!, /观察.*1\.0 小时/);
});

test('报告只看历史日志，即使配置损坏仍可脱敏展示且不联网', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.config.CREDENTIALS_PATH, '{private-broken');
  fs.writeFileSync(f.file, 'a OK  33ms\nb FAIL token=private-value\n');
  await f.run('--report');
  assert.equal(f.calls.length, 0);
  assert.equal(f.notices.length, 0);
  assert.match(f.consoleLogs.join(' '), /OK 1，FAIL 1/);
  assert.doesNotMatch(f.consoleLogs.join(' '), /private/);
});

test('换成其他账号不恢复，换回原账号后才重新探活', async t => {
  const f = await fixture(t);
  f.due();
  f.save('first');
  await f.run();
  f.gateway.mobile = '13900000000';
  f.save('other-account');
  f.due(interval);
  await f.tick();
  assert.equal(f.lines().filter(l => l.includes(' OK ')).length, 1);
  assert.match(f.notices.at(-1)!, /账号/);
  f.gateway.mobile = '13800000000';
  f.save('second');
  await f.tick();
  assert.match(f.notices.at(-1)!, /恢复/);
  assert.match(f.lines().at(-1)!, / OK /);
});

test('启动时旧会话已失效且未绑定，不能把后来文件里的账号当作原账号', async t => {
  const f = await fixture(t);
  f.due();
  f.save('legacy');
  f.gateway.reply = () => expired;
  await f.run();
  assert.match(f.notices[0], /核对/);
  f.gateway.reply = undefined;
  f.save('replacement');
  await f.tick();
  await f.tick();
  assert.equal(f.notices.length, 1);
  assert.equal(f.config.loadCredentials()?.accountKey, undefined);
  assert.equal(f.lines().filter(line => line.includes(' OK ')).length, 0);
});

test('另一个写入占用时不静默漏掉预警，解除占用后自动补记原账号', async t => {
  const f = await fixture(t);
  f.due();
  f.save('legacy');
  const pending = f.config.CREDENTIALS_PATH + '.tmp';
  fs.writeFileSync(pending, 'private-busy');
  await f.run();
  await f.tick();
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /保存|写入/);
  assert.deepEqual(f.calls, ['venue/legacy', 'account/legacy']);
  assert.doesNotMatch(f.notices[0], /private-/);
  assert.equal(fs.readFileSync(pending, 'utf8'), 'private-busy');
  fs.unlinkSync(pending);
  await f.tick();
  assert.ok(f.config.loadCredentials()?.accountKey);
  assert.match(f.lines().at(-1)!, / OK /);
});

test('缺失、损坏和网络超时都不终止，也不误报登录失效', async t => {
  const f = await fixture(t);
  f.due();
  await f.run();
  fs.writeFileSync(f.config.CREDENTIALS_PATH, '{private-value');
  await f.tick();
  fs.unlinkSync(f.config.CREDENTIALS_PATH);
  f.save('first');
  f.gateway.reply = () => { throw new Error('private-network'); };
  await f.tick();
  f.gateway.reply = undefined;
  await f.tick();
  assert.match(f.lines().at(-1)!, / OK /);
  assert.match(f.lines().join(' '), / ERR /);
  assert.doesNotMatch([...f.lines(), ...f.consoleLogs, ...f.notices].join(' '), /private-|登录态失效/);
});

for (const [name, reply] of [['过期', expired], ['网关刷新', renew]] as const) {
  test('旧请求返回' + name + '时已重新导入，不误报旧结果、不覆盖新会话', async t => {
    const f = await fixture(t);
    f.due();
    f.save('first');
    await f.run();
    f.due(interval);
    f.gateway.reply = () => {
      f.gateway.reply = undefined;
      f.save('second');
      return reply;
    };
    await f.tick();
    assert.equal(f.config.loadCredentials()?.xCentreToken, 'second');
    assert.equal(f.notices.length, 0);
    assert.equal(f.lines().filter(l => l.includes(' OK ')).length, 1);
    await f.tick();
    assert.deepEqual(f.calls.slice(-2), ['venue/second', 'account/second']);
  });
}

test('显式指定监控时长时，在期限内按指定间隔探测', async t => {
  const f = await fixture(t);
  f.due();
  f.save('first');
  await f.run('--interval', '1800', '--max-hours', '1');
  f.due(1800_000);
  await f.tick(1800_000);
  f.due(1800_000);
  await f.tick(1800_000);
  assert.equal(f.lines().length, 2);
  assert.equal(f.calls.filter(c => c.startsWith('account')).length, 1);
});

test('临时观察只登记计划，按首次观察时刻每天一次，满五天后每两小时一次，第八天结束', async t => {
  const f = await fixture(t);
  await f.observe(10 * hour);
  assert.equal(f.calls.length, 0);
  assert.equal(f.state().next, start + 14 * hour);
  await f.run();
  await f.tick(14 * hour - 1);
  assert.equal(f.calls.length, 0);
  await f.tick(1);
  for (let day = 2; day <= 5; day++) await f.tick(24 * hour);
  assert.equal(f.calls.length, 5);
  for (let i = 0; i < 36; i++) {
    await f.tick(2 * hour - 1);
    assert.equal(f.calls.length, 5 + i);
    await f.tick(1);
  }
  assert.equal(f.state().status, 'completed');
  assert.equal(f.state().lastOk, start + 182 * hour);
  await f.tick(24 * hour);
  assert.equal(f.calls.length, 41);
  assert.ok(f.calls.every(c => c === 'account/private-observation'));
  assert.deepEqual(f.notices, []);
  f.due(interval);
  await f.tick();
  assert.deepEqual(f.calls.slice(-2), ['venue/private-observation', 'account/private-observation']);
});

test('休眠错过多个节点只检查一次，重启、重复开启、手动停止不重复请求', async t => {
  const f = await fixture(t);
  await f.observe();
  await f.run('--max-hours', '130');
  await f.tick(129 * hour);
  assert.equal(f.calls.length, 1);
  assert.equal(f.state().next, start + 130 * hour);
  await f.run('--observe');
  await f.tick(hour);
  await f.run();
  assert.equal(f.calls.length, 2);
  await f.run('--stop-observation');
  await f.tick(2 * hour);
  assert.equal(f.calls.length, 2);
  assert.equal(f.state().status, 'stopped');
});

test('仅网关失效可在内存换新，不改本地凭据，业务失效后留存时间且重启不再观察', async t => {
  const f = await fixture(t);
  await f.observe(120 * hour);
  const before = fs.readFileSync(f.config.CREDENTIALS_PATH, 'utf8');
  await f.run('--max-hours', '5');
  f.gateway.reply = () => { f.gateway.reply = undefined; return renew; };
  await f.tick(2 * hour);
  assert.equal(f.calls.length, 2);
  assert.equal(f.state().lastOk, start + 2 * hour);
  assert.equal(f.state().renewals, 1);
  f.gateway.reply = () => expired;
  await f.tick(2 * hour);
  assert.equal(f.state().status, 'expired');
  assert.equal(f.state().expiredAt, start + 4 * hour);
  assert.equal(f.notices.length, 1);
  await f.tick(hour);
  await f.run('--observe');
  await f.run();
  await f.tick(24 * hour);
  assert.equal(f.calls.length, 3);
  assert.equal(f.notices.length, 1);
  assert.equal(fs.readFileSync(f.config.CREDENTIALS_PATH, 'utf8'), before);
  await f.run('--report');
  assert.match(f.consoleLogs.join(' '), /最近有效.*首次检测失效/);
  assert.doesNotMatch([fs.readFileSync(f.progress, 'utf8'), ...f.consoleLogs, ...f.notices, ...f.lines()].join(' '),
    /private-|13800000000|gateway_/);
  assert.ok(!fs.readFileSync(f.progress, 'utf8').includes(f.config.loadCredentials()!.accountKey!));
  assert.doesNotMatch([...f.consoleLogs, ...f.notices, ...f.lines()].join(' '), /[a-f0-9]{64}/);
});

test('断网和网关拒绝不算业务失效，只在下一观察节点重试', async t => {
  const f = await fixture(t);
  await f.observe(120 * hour);
  await f.run();
  f.gateway.reply = () => { throw new Error('private-error'); };
  await f.tick(2 * hour);
  await f.tick();
  assert.equal(f.calls.length, 1);
  f.gateway.reply = () => ({ ret: ['FAIL_SYS_TOKEN_EXPIRED'] });
  await f.tick(2 * hour - interval);
  assert.equal(f.state().status, 'active');
  assert.equal(f.state().expiredAt, undefined);
  assert.equal(f.lines().filter(l => l.includes(' ERR ')).length, 2);
  assert.equal(f.notices.length, 0);
  f.gateway.reply = undefined;
  await f.tick(2 * hour);
  assert.equal(f.state().lastOk, Date.now());
  assert.equal(f.calls.length, 3);
});

test('任务探测与临时观察同一时刻只查一轮，非观察时点的任务失效也立即终止观察', async t => {
  const f = await fixture(t);
  await f.observe(120 * hour);
  f.due(2 * hour);
  await f.run();
  await f.tick(2 * hour);
  assert.deepEqual(f.calls, ['venue/private-observation', 'account/private-observation']);
  assert.equal(f.state().lastOk, Date.now());
  assert.equal(f.lines().length, 1);
  f.due(interval);
  f.gateway.reply = () => expired;
  await f.tick();
  assert.equal(f.state().status, 'expired');
  assert.equal(f.notices.length, 1);
  f.tasks();
  await f.tick(5 * hour);
  assert.equal(f.calls.length, 3);
});

test('临时观察避开预检、捡漏和在途操作，结束后不补发已跳过的节点', async t => {
  const f = await fixture(t);
  await f.observe(120 * hour);
  await f.run();
  for (const patch of [
    { status: 'running', mode: 'watch', until: start + 4 * hour },
    { status: 'running', immediate: true, creatingAt: start + 4 * hour },
    { status: 'waiting' },
  ]) {
    f.tasks(job(Date.now() + 2 * hour + 240_000, { ...patch, createdAt: Date.now() + 2 * hour }));
    await f.tick(2 * hour);
    f.tasks();
    await f.tick();
    assert.equal(f.calls.length, 0);
  }
  await f.tick(2 * hour);
  assert.equal(f.calls.length, 1);
});

test('更换业务会话时不把旧请求的失效归到新会话，不自动换号续测', async t => {
  const f = await fixture(t);
  await f.observe(120 * hour);
  await f.run();
  f.gateway.reply = () => { f.save('replacement'); return expired; };
  await f.tick(2 * hour);
  assert.equal(f.state().status, 'changed');
  assert.equal(f.state().expiredAt, undefined);
  assert.equal(f.config.loadCredentials()?.xCentreToken, 'replacement');
  await f.tick(24 * hour);
  assert.equal(f.calls.length, 1);
  assert.equal(f.notices.length, 0);
});

test('临时观察时发现账号不匹配单独停止，不误判为业务过期', async t => {
  const f = await fixture(t);
  await f.observe(120 * hour);
  await f.run();
  f.gateway.mobile = '13900000000';
  await f.tick(2 * hour);
  await f.tick(2 * hour);
  assert.equal(f.state().status, 'mismatch');
  assert.equal(f.state().expiredAt, undefined);
  assert.equal(f.calls.length, 1);
  assert.match(f.notices[0], /账号/);
});

test('休眠到下个节点前一秒不连发，任务早一秒也能合并观察', async t => {
  const f = await fixture(t);
  await f.observe(118 * hour);
  await f.run();
  await f.tick(4 * hour - 1000);
  assert.equal(f.calls.length, 0);
  await f.tick(1000);
  assert.equal(f.calls.length, 1);
  f.due(2 * hour - 1000);
  await f.tick(2 * hour - 1000);
  assert.deepEqual(f.calls.slice(1), ['venue/private-observation', 'account/private-observation']);
  await f.tick(1000);
  assert.equal(f.calls.length, 3);
  assert.equal(f.state().next, start + 8 * hour);
});

test('超过八天才唤醒，无任务不补查，原任务仍能检查', async t => {
  const f = await fixture(t);
  await f.observe();
  await f.run();
  await f.tick(9 * 24 * hour);
  assert.equal(f.calls.length, 0);
  assert.equal(f.state().status, 'completed');
  f.due(interval);
  await f.tick();
  assert.equal(f.calls.length, 2);
});

test('只收到系统登录拒绝时停止探测，不把它记为业务过期时间', async t => {
  const f = await fixture(t);
  await f.observe();
  await f.run();
  f.gateway.reply = () => ({ ret: ['FAIL_SYS_SESSION_EXPIRED::private-value'] });
  await f.tick(24 * hour);
  await f.tick(24 * hour);
  assert.equal(f.calls.length, 1);
  assert.equal(f.state().status, 'rejected');
  assert.equal(f.state().expiredAt, undefined);
  assert.match(f.notices[0], /原因未确认/);
});

test('进度文件损坏不影响任务检查，不输出损坏的内容', async t => {
  const f = await fixture(t);
  await f.observe();
  fs.writeFileSync(f.progress, '{private-corrupt');
  f.due();
  await f.run();
  await f.tick(24 * hour);
  assert.equal(f.calls.length, 2);
  assert.equal(f.lines().length, 1);
  assert.equal(f.consoleLogs.filter(l => l.includes('临时观察未完成')).length, 1);
  await f.run('--report');
  assert.match(f.consoleLogs.join(' '), /进度无法读取/);
  assert.doesNotMatch(f.consoleLogs.join(' '), /private-/);
});

test('已运行的监控可加载新计划，检查中停止不被旧回包重新开启', async t => {
  const f = await fixture(t);
  await f.run();
  await f.observe(120 * hour);
  await f.tick(interval);
  assert.ok(f.consoleLogs.some(l => /临时观察.*观察中.*下次计划/.test(l)));
  f.gateway.reply = () => {
    fs.writeFileSync(f.progress, JSON.stringify({ ...f.state(), status: 'stopped' }));
    return expired;
  };
  await f.tick(2 * hour - interval);
  await f.tick(2 * hour);
  assert.equal(f.calls.length, 1);
  assert.equal(f.state().status, 'stopped');
  assert.equal(f.state().expiredAt, undefined);
  assert.equal(f.notices.length, 0);
});

test('只拒绝缺少绑定的观察计划，不引发联网或终止常规监控', async t => {
  const f = await fixture(t);
  const code = process.exitCode;
  t.after(() => { process.exitCode = code; });
  t.mock.method(console, 'error', () => {});
  f.save('legacy');
  await f.run('--observe');
  assert.equal(process.exitCode, 1);
  assert.equal(fs.existsSync(f.progress), false);
  assert.equal(f.calls.length, 0);
  process.exitCode = code;
  f.due();
  await f.run();
  assert.ok(f.config.loadCredentials()?.accountKey);
  assert.deepEqual(f.calls, ['venue/legacy', 'account/legacy']);
});
