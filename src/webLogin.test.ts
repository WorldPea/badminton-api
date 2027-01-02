import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import type { WebSession } from './modules.ts';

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

function client(port: number) {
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
  return { origin, request, login };
}

async function serveLocal(t: TestContext, load: (file: string) => Promise<unknown>) {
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
  return { port: address.port, ...client(address.port) };
}

test('订场对话、流式回复和业务路由只接收已验证的网页登录会话，重新登录、退出和到期使旧引用失效', async t => {
  const { root, auth, load } = await workspace(t);
  await auth.setWebAccount(username, password);
  fs.writeFileSync(path.join(root, 'src/modules.ts'), `
    export const seen = [];
    const record = session => { seen.push(session); return { ok: true }; };
    export function loadModules() {
      return new Map(['badminton', 'knowledge'].map(id => [id, {
        id, page: id === 'badminton' ? '/' : undefined,
        reply: (_, id, live) => record(live.webSession),
        routes: { ['POST /api/' + id]: (_, url, session) => record(session) },
      }]));
    }
  `);
  const { seen }: { seen: (WebSession | undefined)[] } = await load('modules.ts');
  const { origin, request, login } = await serveLocal(t, load);
  const enter = async (headers = {}) => (await login(form(), headers)).headers['set-cookie']![0].split(';')[0];
  const cookie = await enter();
  const send = async (cookie: string, route = '/api/agent', accept = 'application/json') => {
    const response = await request(route, { cookie, origin, accept, 'x-agent-session': 'same-agent-session' }, '{"messages":[]}');
    assert.equal(response.status, 200);
    const session = seen.shift();
    if (session) {
      assert.ok(session.active());
      assert.ok(session.id && !cookie.includes(session.id) && !response.text.includes(session.id));
    }
    return session;
  };
  const first = await send(cookie);
  assert.ok(first);
  assert.equal((await send(cookie, '/api/agent', 'text/event-stream'))?.id, first.id);
  assert.equal((await send(cookie, '/api/badminton'))?.id, first.id);
  assert.equal(await send(cookie, '/api/agent?module=knowledge'), undefined);
  assert.equal(await send(cookie, '/api/knowledge'), undefined);
  const other = await send(await enter());
  assert.ok(other && other.id !== first.id && first.active());
  const renewed = await enter({ cookie });
  assert.equal(first.active(), false);
  const next = await send(renewed);
  assert.ok(next && next.id !== first.id);
  assert.equal((await request('/logout', { cookie: renewed, origin }, '')).status, 303);
  assert.equal(next.active(), false);
  assert.equal(other.active(), true);
  const future = Date.now() + 7 * 86400_000;
  t.mock.method(Date, 'now', () => future);
  assert.equal(other.active(), false);
});

test('真实网页服务在所有业务路由前校验登录，支持多台设备各自退出', async t => {
  const { root, auth, load } = await workspace(t);
  await auth.setWebAccount(username, password);
  const { origin, request, login, port } = await serveLocal(t, load);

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
    assert.equal((await request('/data/web-sessions.local.json', { cookie })).status, 404);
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

  await t.test('会话写入失败时不签发新凭证，也不把退出误报为成功', async t => {
    const cookie = (await login()).headers['set-cookie']![0].split(';')[0];
    const file = fs.realpathSync(path.join(root, 'data/web-sessions.local.json'));
    const saved = fs.readFileSync(file);
    const rename = fs.renameSync;
    const failure = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (to === file) throw new Error('模拟写入失败');
      rename(from, to);
    });
    for (const res of [await login(), await request('/logout', { cookie, origin }, '')]) {
      assert.equal(res.status, 500);
      assert.ok(!res.headers['set-cookie']);
    }
    failure.mock.restore();
    assert.ok(saved.equals(fs.readFileSync(file)));
    assert.equal((await request('/api/modules', { cookie })).status, 200);
    assert.equal((await request('/logout', { cookie, origin }, '')).status, 303);
    assert.equal((await request('/api/modules', { cookie })).status, 401);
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

test('共享数据跨版本保留网页登录，退出、原到期时间和重设账号仍然生效', async t => {
  const first = await workspace(t);
  const second = await workspace(t);
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'web-login-data-'));
  t.after(() => fs.rmSync(shared, { recursive: true, force: true }));
  for (const { root } of [first, second]) {
    fs.symlinkSync(shared, path.join(root, 'data'), 'junction');
    fs.writeFileSync(path.join(root, 'modules.local.json'), '{"modules":{"knowledge":true}}');
    fs.writeFileSync(path.join(root, 'offline.mjs'), `
      import http from 'node:http';
      Date.now = () => Number(process.env.TEST_TIME);
      const listen = http.Server.prototype.listen;
      http.Server.prototype.listen = function () {
        this.once('listening', () => process.send(this.address().port));
        return listen.call(this, 0, '127.0.0.1');
      };
    `);
  }
  const start = Date.now();
  const host = new URL(domain).host;
  async function serve(cwd: string, day: number, check: (api: ReturnType<typeof client>) => Promise<void>) {
    const child = fork('src/server.ts', ['--require-login'], {
      cwd, execArgv: ['--import', './offline.mjs'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      timeout: 10000, killSignal: 'SIGKILL',
      env: { ...process.env, BADMINTON_WEB_ORIGIN: domain, TEST_TIME: String(start + day * 86400_000) },
    });
    const closed = once(child, 'close');
    try {
      const [port] = await Promise.race([once(child, 'message'), closed.then(() => [null])]);
      assert.ok(typeof port === 'number', '隔离服务未成功监听');
      await check(client(port));
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  }
  const account = 'web-' + randomBytes(6).toString('hex');
  const signIn = async (login: ReturnType<typeof client>['login']) => {
    const res = await login(form(account), { host, origin: domain });
    assert.equal(res.status, 303);
    return res.headers['set-cookie']![0].split(';')[0];
  };
  await first.auth.setWebAccount(account, password);
  let loggedOut = '', retained = '', recent = '';
  await serve(first.root, 0, async ({ login }) => {
    loggedOut = await signIn(login);
    retained = await signIn(login);
  });
  const file = path.join(shared, 'web-sessions.local.json');
  const saved = fs.readFileSync(file, 'utf8');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  for (const cookie of [loggedOut, retained]) {
    assert.ok(!saved.includes(cookie.slice(cookie.indexOf('=') + 1)), '会话文件不能保存原始 Cookie 值');
  }
  await serve(second.root, 6, async ({ request, origin }) => {
    assert.equal((await request('/api/modules', { host, cookie: loggedOut })).status, 200);
    const renamed = loggedOut.replace('__Host-badminton', 'badminton_' + new URL(origin).port);
    assert.equal((await request('/api/modules', { cookie: renamed })).status, 401);
    assert.equal((await request('/logout', { host, origin: domain, cookie: loggedOut }, '')).status, 303);
  });
  await serve(first.root, 6, async ({ request, login }) => {
    assert.equal((await request('/api/modules', { host, cookie: loggedOut })).status, 401);
    assert.equal((await request('/api/modules', { host, cookie: retained })).status, 200);
    recent = await signIn(login);
  });
  await serve(second.root, 7, async ({ request }) => {
    assert.equal((await request('/api/modules', { host, cookie: retained })).status, 401);
    assert.equal((await request('/api/modules', { host, cookie: recent })).status, 200);
  });
  const original = fs.readFileSync(file, 'utf8');
  const changed = JSON.parse(original);
  changed.entries[0][1].expires = start + 14 * 86400_000;
  for (const damaged of ['{', JSON.stringify(changed)]) {
    fs.writeFileSync(file, damaged);
    await serve(first.root, 7, async ({ request }) => {
      for (const cookie of [retained, recent]) {
        assert.equal((await request('/api/modules', { host, cookie })).status, 401);
      }
      assert.equal((await request('/login', { host })).status, 200);
    });
  }
  fs.writeFileSync(file, original);
  await second.auth.setWebAccount(account, password);
  await serve(first.root, 7, async ({ request }) => {
    assert.equal((await request('/api/modules', { host, cookie: recent })).status, 401);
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
