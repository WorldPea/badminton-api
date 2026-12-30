import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

const username = '订场测试';
const password = randomBytes(20).toString('base64') + ' +&球';
const form = (name = username, pass = password) => new URLSearchParams({ username: name, password: pass }).toString();
const domain = 'https://booking.example.org';

async function workspace(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'web-login-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(import.meta.dirname, path.join(root, 'src'), { recursive: true, filter: f => !f.endsWith('.test.ts') });
  fs.cpSync(path.resolve(import.meta.dirname, '../public'), path.join(root, 'public'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(root, 'modules.local.json'), '{"modules":{"badminton":true,"knowledge":true}}');
  const load = (file: string) => import(pathToFileURL(path.join(root, 'src', file)).href);
  const auth: typeof import('./core/webLogin.ts') = await load('core/webLogin.ts');
  return { root, auth, load, file: path.join(root, 'data/web-account.local.json') };
}

test('网页账号必须单独配置，错误、空配置与损坏文件不能降级为免登录', async t => {
  const { root, auth, file } = await workspace(t);
  assert.equal(auth.webLogin(false), undefined);
  assert.throws(() => auth.webLogin(true), /网页账号/);
  assert.throws(() => auth.webLogin(false, domain), /网页账号/);
  for (const origin of ['http://booking.example.org', domain + '/path', '', '*']) {
    assert.throws(() => auth.webLogin(false, origin), /HTTPS/);
  }
  const run = (first: string, second: string) => spawnSync(process.execPath, ['src/webAccount.ts', username],
    { cwd: root, input: first + '\n' + second + '\n', encoding: 'utf8', timeout: 5000 });
  assert.notEqual(run('short', 'short').status, 0);
  assert.equal(fs.existsSync(file), false);
  const success = run(password, password);
  assert.equal(success.status, 0, success.stderr);
  const saved = fs.readFileSync(file, 'utf8');
  assert.ok(!(saved + success.stdout + success.stderr).includes(password));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(typeof auth.webLogin(false), 'function');
  assert.notEqual(run(password, 'mismatch').status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
  await auth.setWebAccount(username, password);
  assert.notEqual(JSON.parse(fs.readFileSync(file, 'utf8')).salt, JSON.parse(saved).salt);
  for (const malformed of ['{', '{}', '{"username":"test","salt":"bad","hash":"bad"}']) {
    fs.writeFileSync(file, malformed);
    assert.throws(() => auth.webLogin(false), /配置无效/);
  }
});

test('真实网页服务在所有业务路由前校验登录，支持多台设备各自退出', async t => {
  const { root, auth, load } = await workspace(t);
  await auth.setWebAccount(username, password);
  const previous = process.env.BADMINTON_WEB_ORIGIN;
  process.env.BADMINTON_WEB_ORIGIN = domain;
  t.after(() => {
    if (previous === undefined) delete process.env.BADMINTON_WEB_ORIGIN;
    else process.env.BADMINTON_WEB_ORIGIN = previous;
  });
  let server!: http.Server;
  const listen = http.Server.prototype.listen;
  const intercept = t.mock.method(http.Server.prototype, 'listen', function (this: http.Server) {
    server = this;
    return listen.call(this, { port: 0, host: '127.0.0.1' });
  });
  t.mock.method(console, 'log', t.diagnostic.bind(t));
  await load('server.ts');
  intercept.mock.restore();
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  if (!server.listening) await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const origin = 'http://127.0.0.1:' + port;
  function request(route: string, headers: Record<string, string> = {}, body?: string) {
    return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
      const req = http.request(origin + route, {
        method: body === undefined ? 'GET' : 'POST', headers,
      }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  const login = (body = form(), headers = {}) => request('/login',
    { origin, 'content-type': 'application/x-www-form-urlencoded', ...headers }, body);

  await t.test('匿名只见登录页，直接访问订单、建单、退款、定时任务与流式对话均被拦截', async () => {
    for (const route of ['/', '/assistant.html', '/index.html', '/app.js']) {
      const res = await request(route);
      assert.equal(res.status, 303);
      assert.equal(res.headers.location, '/login');
    }
    const page = await request('/login');
    assert.match(page.text, /autocomplete="current-password"/);
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.equal((await request('/login.css')).status, 200);
    for (const route of ['modules', 'state', 'order', 'orders', 'tasks', 'matrix', 'refund/preview']) {
      const res = await request('/api/' + route, { cookie: 'wrong=test', 'x-agent-session': 'test-session-1234' });
      assert.equal(res.status, 401, route);
      assert.equal(res.headers['x-badminton-login'], 'required');
      assert.deepEqual(Object.keys(JSON.parse(res.text)), ['error']);
    }
    for (const route of ['preview', 'book', 'task', 'task/cancel', 'task/remove', 'cancel', 'config',
      'agent/max-price', 'agent/stop', 'agent?module=knowledge']) {
      const res = await request('/api/' + route, { origin, accept: 'text/event-stream' }, 'invalid JSON');
      assert.equal(res.status, 401, route);
    }
    assert.equal(fs.existsSync(path.join(root, 'data/tasks.json')), false);
  });

  await t.test('账号与密码缺一不可，拒绝跨站、过大或不合格式的请求', async () => {
    assert.equal((await request('/login', {}, form())).status, 403);
    assert.equal((await login(form(), { origin: 'https://other.invalid' })).status, 403);
    assert.equal((await login(form(), { host: 'other.invalid', 'x-forwarded-host': 'booking.example.org' })).status, 403);
    assert.equal((await login(form(), { 'content-type': 'application/json' })).status, 400);
    assert.equal((await login(form() + '&username=extra')).status, 400);
    assert.equal((await login(form(username, 'x'.repeat(5000)))).status, 400);
    for (const invalid of [form('another'), form(username, 'incorrect')]) {
      const res = await login(invalid);
      assert.equal(res.status, 401);
      assert.equal(res.headers['set-cookie'], undefined);
      assert.match(res.text, /账号或密码不正确/);
      assert.ok(!res.text.includes(password));
    }
  });

  await t.test('登录后只开放允许的页面和接口，退出立即撤销当前会话，过期后拒绝旧凭据', async () => {
    const first = await login();
    const second = await login();
    assert.equal(first.status, 303);
    assert.equal(first.headers.location, '/');
    const header = first.headers['set-cookie']![0];
    assert.match(header, /HttpOnly; SameSite=Lax; Max-Age=604800/);
    const cookie = header.split(';')[0];
    const other = second.headers['set-cookie']![0].split(';')[0];
    assert.ok(cookie !== other);
    for (const route of ['/', '/assistant.html']) assert.match((await request(route, { cookie })).text, /action="\/logout"/);
    assert.equal((await request('/data/web-account.local.json', { cookie })).status, 404);
    assert.equal((await request('/api/tasks', { cookie })).status, 200);
    assert.equal((await request('/api/book', { cookie }, '{}')).status, 403);
    assert.equal((await request('/api/agent', { cookie, origin }, 'invalid')).status, 400);
    assert.equal((await request('/logout', { cookie, origin: 'https://other.invalid' }, '')).status, 403);
    assert.equal((await request('/api/modules', { cookie })).status, 200);
    const out = await request('/logout', { cookie, origin }, '');
    assert.match(out.headers['set-cookie']![0], /Max-Age=0/);
    assert.equal(out.headers.location, '/login');
    assert.equal((await request('/api/modules', { cookie })).status, 401);
    assert.equal((await request('/api/modules', { cookie: other })).status, 200);
    const future = Date.now() + 7 * 86400_000;
    const clock = t.mock.method(Date, 'now', () => future);
    assert.equal((await request('/api/tasks', { cookie: other })).status, 401);
    clock.mock.restore();
  });

  await t.test('只接受预设的 HTTPS 来源，域名登录下发 Secure Cookie', async () => {
    const host = new URL(domain).host;
    assert.equal((await login(form(), { host })).status, 403);
    const res = await login(form(), { host, origin: domain });
    assert.equal(res.status, 303);
    const set = res.headers['set-cookie']![0];
    assert.match(set, /^__Host-badminton=.*; Secure$/);
    const cookie = set.split(';')[0];
    assert.equal((await request('/api/modules', { host, cookie })).status, 200);
    assert.equal((await request('/api/modules', { cookie })).status, 401);
    const renamed = cookie.replace('__Host-badminton', 'badminton_' + port);
    assert.equal((await request('/api/modules', { cookie: renamed })).status, 401);
    assert.equal((await request('/api/task', { host, cookie, origin }, '{}')).status, 403);
  });

  await t.test('连续失败限速，等待一分钟后可以重新登录', async () => {
    for (let i = 0; i < 5; i++) assert.equal((await login(form(username, 'wrong'))).status, 401);
    const blocked = await login();
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers['retry-after']) > 0);
    const later = Date.now() + 60_001;
    const clock = t.mock.method(Date, 'now', () => later);
    assert.equal((await login()).status, 303);
    clock.mock.restore();
  });
});

test('网页会话过期才跳转登录，不重发提交，也不拦截乐动力业务的 401', async () => {
  const redirects: string[] = [];
  let calls = 0;
  const page = vm.createContext({
    location: { replace: (url: string) => redirects.push(url) },
    fetch: async () => new Response('{}', { status: 401, headers: ++calls === 1 ? {} : { 'X-Badminton-Login': 'required' } }),
  });
  vm.runInContext(fs.readFileSync(new URL('../public/stream.js', import.meta.url), 'utf8'), page);
  const submit = () => page.webFetch('/api/book', { method: 'POST' });
  assert.equal((await submit()).status, 401);
  assert.deepEqual(redirects, []);
  await assert.rejects(submit(), /重新登录/);
  assert.deepEqual(redirects, ['/login']);
  assert.equal(calls, 2);
});
