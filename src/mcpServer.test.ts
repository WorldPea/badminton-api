import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { connectMcp } from './mcp/client.ts';
import { selectTools } from './mcp/schema.ts';
import { createMcpServer } from './mcpServer/server.ts';
import type { Dependencies } from './mcpServer/tools.ts';
import type { VenueApi } from './mcpServer/venue.ts';
import { LoginExpiredError } from './mtop.ts';

const token = 'fixture-readonly-secret-0123456789';
const tools = ['getStadiumInfo', 'getBookingRules', 'queryAvailableCourts'];
const config = { enabled: true, bearerToken: token, tools };
const version = '2025-11-25';
const protocol = 'MCP-Protocol-Version';
const date = '2026-12-25';
const noon = Date.parse(date + 'T12:00:00+08:00');
const settings = {
  release: { daysBefore: 5, time: '07:00:00', tzOffset: '+08:00' },
  stadiumId: 812345, propertyValueId: 321456, maxPrice: 45678,
  contactMobile: '13800001111', serverChanKey: 'private-notify', plan: { courts: ['private-choice'] },
};
const secret = {
  mobile: '13900001111', accountKey: 'private-account', userId: 'private-user', token: 'private-login',
  cardPrice: 12345, discountedPrice: 9876, balance: 68235, tasks: ['private-task'], notes: 'private-notes',
  preference: 'private-pref', traceId: 'private-trace', session: 'private-session', orderId: 'private-order',
};
const info = {
  ...secret, name: '测试羽毛球馆', address: '测试路 8 号', workdayTime: '08:00-23:00', weekendTime: '09:00-23:00',
  stayInPeopleNum: 19283, businessStatus: 'private-status',
};
const row = {
  ...secret, inventory: 1, inSell: 'AVALIABLE_FOR_SALE', lock: false, overdue: false, curUserOrder: null,
  reserveId: 'private-reserve', commodityId: 'private-commodity', pieceId: 88231, mergedCells: 1,
  startTime: '10:00', endTime: '11:00', originPrice: 12500, price: 9876,
};
const matrix = { ...secret, records: [
  { ...secret, name: 'B7', capacity: 1, rowList: [row, { ...row, startTime: '11:00', endTime: '12:00', curUserOrder: secret }] },
  { name: 'A10', capacity: 1, rowList: [{ ...row, inventory: 0 }, { ...row, startTime: '11:00', endTime: '12:00', lock: true }] },
] };
const api: VenueApi = { stadiumDetail: async () => info, matrixPrice: async () => matrix };

function clean(text: string) {
  for (const bait of [token, ...Object.keys(secret), ...Object.values(secret), 'private-', 'reserveId', 'commodityId',
    'pieceId', row.pieceId, 'curUserOrder', 'originPrice', 'inventory', '98.76', '123.45', 'stayInPeopleNum',
    info.stayInPeopleNum, settings.stadiumId, settings.propertyValueId, settings.contactMobile, 'serverChanKey', '/fake/']) {
    assert.equal(text.includes(String(bait)), false, String(bait));
  }
}

const request = (method: string, params: unknown = {}, id: string | number = 1) => ({ jsonrpc: '2.0', method, params, id });
const invoke = (name: string, args: unknown = {}, id: string | number = 1) => request('tools/call', { name, arguments: args }, id);
const initialize = (protocolVersion: string) => request('initialize', { protocolVersion, clientInfo: { name: 'fake', version: '1' }, capabilities: {} });
type Options = { method?: string; path?: string; headers?: Record<string, string | null>; signal?: AbortSignal; chunked?: boolean };

async function fixture(t: TestContext, deps: Partial<Dependencies> = {}, allowed = tools) {
  let now = noon;
  let calls = 0;
  const server = createMcpServer({ ...config, port: 0, tools: allowed }, {
    now: () => now, settings: () => settings, ...deps, api: signal => {
      calls++;
      return deps.api ? deps.api(signal) : api;
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const url = new URL(`http://127.0.0.1:${addr.port}/mcp`);
  const send = (message: unknown, options: Options = {}) => new Promise<{
    status: number; headers: http.IncomingHttpHeaders; raw: string; body: any;
  }>((resolve, reject) => {
    const headers: Record<string, string> = {
      Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
      Authorization: 'Bearer ' + token, [protocol]: version,
    };
    for (const [key, value] of Object.entries(options.headers ?? {})) {
      if (value === null) delete headers[key];
      else headers[key] = value;
    }
    const req = http.request(url, {
      method: options.method ?? 'POST', path: options.path ?? '/mcp', headers, signal: options.signal, agent: false,
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, raw, body: raw && JSON.parse(raw) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (options.chunked) req.write(' ');
    req.end(typeof message === 'string' ? message : JSON.stringify(message));
  });
  const call = async (name: string, args?: unknown, id?: string | number) => {
    const { body, raw, status } = await send(invoke(name, args, id));
    assert.equal(status, 200);
    clean(raw);
    assert.equal(body.id, id ?? 1);
    assert.ok(body.result, raw);
    return { error: body.result.isError, text: body.result.content[0].text as string };
  };
  return { send, call, url, calls: () => calls, set: (ms: number) => { now = ms; } };
}

test('项目 MCP 客户端在随机端口握手、筛选并实际调用三个只读工具', async t => {
  const { url, calls, set } = await fixture(t);
  const allowedTools = tools.map(name => ({ name, description: name }));
  const signal = AbortSignal.timeout(3000);
  const client = await connectMcp({ url, bearerToken: token, allowedTools }, signal);
  try {
    const list = await client.listTools(signal);
    assert.deepEqual(list.map(tool => tool.name), tools);
    assert.deepEqual(selectTools(allowedTools, list).map(tool => tool.function.name), tools);
    clean(JSON.stringify(list));
    assert.equal(calls(), 0);
    assert.match(await client.callTool('getBookingRules', {}, signal), /全程同场/);
    assert.match(await client.callTool('getStadiumInfo', {}, signal), /测试羽毛球馆/);
    set(noon + 3000);
    assert.match(await client.callTool('queryAvailableCourts', { date }, signal), /可订¥125/);
    assert.equal(calls(), 2);
  } finally {
    await client.close();
  }
});

test('版本协商、初始化通知、ping 和各类 JSON-RPC 错误', async t => {
  const { send, calls } = await fixture(t);
  const noVersion = { headers: { [protocol]: null } };
  for (const v of [version, '2025-06-18', '2025-03-26', '2099-01-01']) {
    const { body, status, headers } = await send(initialize(v), noVersion);
    assert.equal(status, 200);
    assert.equal(headers['mcp-session-id'], undefined);
    assert.equal(body.result.protocolVersion, v === '2025-06-18' ? v : version);
    assert.deepEqual(body.result.capabilities, { tools: {} });
  }
  for (const method of ['notifications/initialized', 'notifications/unknown', 'notifications/cancelled']) {
    const { status, raw } = await send({ jsonrpc: '2.0', method, params: { requestId: 'unknown' } });
    assert.equal(status, 202);
    assert.equal(raw, '');
  }
  const ping = await send(request('ping', {}, 'ping-id'), {
    headers: { Accept: 'text/event-stream; q=0.8, APPLICATION/JSON', 'Content-Type': 'application/json; charset=utf-8' },
  });
  assert.deepEqual(ping.body, { jsonrpc: '2.0', id: 'ping-id', result: {} });
  assert.equal((await send(request('ping'), noVersion)).status, 400);
  for (const [input, status, code] of [
    ['{"private-":', 400, -32700], [[], 400, -32600], [null, 400, -32600],
    [{ ...request('ping'), jsonrpc: '1.0' }, 400, -32600], [{ ...request('ping'), id: null }, 400, -32600],
    [request('ping', {}, 0.5), 400, -32600], [request('initialize'), 200, -32602], [request('ping', []), 200, -32602],
    [request('resources/list'), 200, -32601], [request('prompts/list'), 200, -32601], [request('private-method'), 200, -32601],
    [request('tools/list', { cursor: 'private-value' }), 200, -32602], [request('tools/call'), 200, -32602],
    [invoke('getBookingRules', null), 200, -32602], [invoke('queryAvailableCourts', []), 200, -32602],
    [request('tools/call', { name: 'getBookingRules', task: {} }), 200, -32602],
  ] as const) {
    const result = await send(input);
    assert.equal(result.status, status);
    assert.equal(result.body.error.code, code);
    clean(result.raw);
  }
  assert.equal((await send(invoke('queryAvailableCourts'), { headers: { [protocol]: '2025-06-18' } })).body.error.code, -32602);
  assert.equal(calls(), 0);
});

test('认证、Host、Origin、版本头、媒体类型、路径、方法和请求长度', async t => {
  const { send, calls, url } = await fixture(t);
  for (const Authorization of [null, 'Basic ' + token, 'Bearer short', 'Bearer ' + token.slice(1) + 'a']) {
    const result = await send(invoke('getStadiumInfo'), { headers: { Authorization } });
    assert.equal(result.status, 401);
    assert.equal(result.headers['www-authenticate'], 'Bearer');
    clean(result.raw);
  }
  for (const headers of [
    { Host: 'bad.example:' + url.port }, { Host: '127.0.0.1:1' }, { Host: 'localhost.example:' + url.port },
    { Origin: 'null' }, { Origin: 'https://' + url.host }, { Origin: 'http://localhost:1' }, { Origin: url.origin + '.example' },
  ] as Record<string, string>[]) assert.equal((await send(invoke('getStadiumInfo'), { headers })).status, 403);
  assert.equal((await send(request('ping'), { headers: { Origin: url.origin } })).status, 200);
  assert.equal((await send(request('ping'), { headers: { Host: 'localhost:' + url.port } })).status, 200);
  for (const Accept of [null, '*/*', 'application/json', 'text/event-stream', 'application/json, text/event-stream;q=0',
    'application/json;q = 0.00, text/event-stream', 'application/jsonp, text/event-stream']) {
    assert.equal((await send(request('ping'), { headers: { Accept } })).status, 406);
  }
  for (const method of ['GET', 'DELETE', 'PUT']) {
    const res = await send(undefined, { method });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'POST');
  }
  assert.equal((await send(request('ping'), { headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await send(initialize(version), { headers: { [protocol]: '2025-03-26' } })).status, 400);
  assert.equal((await send(request('ping'), { path: '/mcp?key=bad' })).status, 404);
  for (const chunked of [true, false]) assert.equal((await send('大'.repeat(6000), { chunked })).status, 413);
  assert.equal(calls(), 0);
});

test('白名单外、未知工具和伪造写操作都按未知工具拒绝', async t => {
  const { send, calls } = await fixture(t, {}, ['getBookingRules']);
  assert.deepEqual((await send(request('tools/list'))).body.result.tools.map((x: any) => x.name), ['getBookingRules']);
  for (const name of ['getStadiumInfo', 'queryAvailableCourts', 'private-name', '__proto__', 'constructor', 'toString',
    'bookNow', 'prepareBooking', 'createOrder', 'payByCard', 'startCardPay', 'createTask', 'cancelTask', 'cancelOrder',
    'startRefund', 'prepareRefund', 'listOrders', 'listTasks', 'getPreferences', 'getLoginStatus', 'queryCardPrice']) {
    const { body, raw } = await send(invoke(name, { date, confirm: true, cardPay: true }));
    assert.deepEqual(body.error, { code: -32602, message: '未知工具' });
    clean(raw);
  }
  assert.equal(calls(), 0);
});

test('参数多余、类型不符、日期或时段越界都在上游调用前拒绝', async t => {
  const { call, calls } = await fixture(t);
  for (const args of [{}, { date: 20261225 }, { date: '2026-12-24' }, { date: '2027-01-01' }, { date: '2026-12-32' },
    { date: '2026-12-2x' }, { date, court: 'B8' }, { date, court: ['B7'] }, { date, court: '*' },
    { date, startTime: '10:00' }, { date, endTime: '12:00' }, { date, startTime: '12:00', endTime: '10:00' },
    { date, startTime: '09:30', endTime: '12:00' }, { date, startTime: '07:00', endTime: '08:00' },
    { date, startTime: '10:00', endTime: '24:00' }, { date, startTime: '10:00', endTime: '10:00' },
    { date, tzOffset: '-03:00' }, { date, now: noon }, { date, stadiumId: 8 }, { date, force: true }, { date, confirm: true },
    { date, toString: 'bad' }, JSON.parse('{"date":"2026-12-25","__proto__":{}}')]) {
    assert.equal((await call('queryAvailableCourts', args)).error, true, JSON.stringify(args));
  }
  for (const name of tools) assert.equal((await call(name, { date, cardPay: true })).error, true);
  assert.equal(calls(), 0);
});

test('返回严格限定的公开字段，原价不同于折扣价，本人订单和其他不可订场次无法区分', async t => {
  const { call, calls, set } = await fixture(t);
  const rules = await call('getBookingRules');
  assert.match(rules.text, /提前 5 天 07:00:00（UTC\+08:00）开抢，原价上限 ¥456\.78/);
  assert.match(rules.text, /24 小时 10 分钟.*最后一小时.*24 小时.*盯到开场/);
  assert.equal(calls(), 0);
  assert.equal((await call('getStadiumInfo')).text, '测试羽毛球馆\n测试路 8 号\n工作日 08:00-23:00\n周末 09:00-23:00');
  set(noon + 3000);
  const full = await call('queryAvailableCourts', { date });
  assert.deepEqual(full.text.split('\n').slice(2), [
    '场地 | 10:00-11:00 | 11:00-12:00',
    'B7 | 可订¥125 | 不可订¥125',
    'A10 | 不可订¥125 | 不可订¥125',
  ]);
  const filtered = await call('queryAvailableCourts', { date, court: 'B7', startTime: '11:00', endTime: '12:00' });
  assert.match(filtered.text, /场地 \| 11:00-12:00\nB7 \| 不可订¥125$/);
  assert.doesNotMatch(filtered.text, /A10|10:00-/);
  assert.equal(calls(), 2);
});

test('上游在公开字段夹带号码、对象、标识或非法原价时关闭输出', async t => {
  for (const value of [
    { ...info, address: settings.contactMobile }, { ...info, name: '测试馆 private-token' },
    { ...info, weekendTime: '/fake/path' }, { ...info, name: secret as any },
  ]) {
    const { call } = await fixture(t, { api: () => ({ ...api, stadiumDetail: async () => value }) });
    assert.equal((await call('getStadiumInfo')).error, true);
  }
  for (const value of [{ ...row, originPrice: -1 }, { ...row, originPrice: 13900001111 }, { ...row, endTime: 'private-reserve' }]) {
    const { call } = await fixture(t, { api: () => ({ ...api, matrixPrice: async () => ({
      records: [{ ...matrix.records[0], rowList: [value] }],
    }) }) });
    assert.equal((await call('queryAvailableCourts', { date })).error, true);
  }
});

test('开售前二十分钟到后十分钟暂停场馆访问，覆盖时区、跨日、配置变更和缓存', async t => {
  let release = settings.release;
  const { set, call, calls } = await fixture(t, { settings: () => ({ ...settings, release }) });
  for (const [time, tzOffset] of [['07:00:00', '+08:00'], ['00:05:30', '-03:30'], ['23:55:59', '+05:45']]) {
    release = { ...settings.release, time, tzOffset };
    const at = Date.parse(date + 'T' + time + tzOffset);
    for (const ms of [-1200000, -1000, 0, 599999]) {
      set(at + ms);
      const target = time.startsWith('23') ? '2026-12-26' : date;
      for (const name of ['getStadiumInfo', 'queryAvailableCourts']) {
        assert.deepEqual(await call(name, name === 'getStadiumInfo' ? {} : { date: target }), { error: true, text: '抢场时段暂停查询' });
      }
      assert.equal((await call('getBookingRules')).error, false);
    }
  }
  assert.equal(calls(), 0);
  release = settings.release;
  const start = Date.parse(date + 'T06:40:00+08:00');
  set(start - 1);
  assert.equal((await call('queryAvailableCourts', { date })).error, false);
  set(start);
  assert.equal((await call('queryAvailableCourts', { date })).text, '抢场时段暂停查询');
  assert.equal(calls(), 1);
  set(start + 1800000);
  assert.equal((await call('getStadiumInfo')).error, false);
  assert.equal(calls(), 2);
});

test('临近抢场时，读取凭据跨过暂停起点则不发送请求，已发请求到点中止', async t => {
  const start = Date.parse(date + 'T06:40:00+08:00');
  let now = start - 50;
  let sent = 0;
  const crossing = await fixture(t, { now: () => now, api: () => {
    now = start;
    return { ...api, stadiumDetail: async () => { sent++; return info; } };
  } });
  assert.equal((await crossing.call('getStadiumInfo')).text, '抢场时段暂停查询');
  assert.equal(sent, 0);
  const inflight = await fixture(t, { now: () => start - 50, api: signal => ({
    ...api, stadiumDetail: async () => {
      sent++;
      await once(signal, 'abort');
      return info;
    },
  }) });
  assert.equal((await inflight.call('getStadiumInfo')).text, '抢场时段暂停查询');
  assert.equal(sent, 1);
});

test('全局节流跨工具跨日期，同日筛选复用快照并保留数据时间，到期才重新查询', async t => {
  const dates: string[] = [];
  const { set, call, calls } = await fixture(t, { api: () => ({ ...api, matrixPrice: async params => {
    dates.push(params.date);
    return matrix;
  } }) });
  const next = '2026-12-31';
  const first = await call('queryAvailableCourts', { date });
  assert.match(first.text, /数据时间 2026-12-25 12:00:00/);
  assert.doesNotMatch(first.text, /缓存/);
  set(noon + 2999);
  assert.match((await call('getStadiumInfo')).text, /频繁/);
  assert.match((await call('queryAvailableCourts', { date: next })).text, /频繁/);
  set(noon + 3000);
  assert.equal((await call('queryAvailableCourts', { date: next })).error, false);
  set(noon + 29999);
  assert.match((await call('queryAvailableCourts', { date, court: 'A10' })).text, /12:00:00.*缓存/);
  set(noon + 30000);
  assert.match((await call('queryAvailableCourts', { date })).text, /12:00:30/);
  assert.deepEqual(dates, [date, next, date]);
  assert.equal(calls(), 3);
});

test('登录失效和其他失败只给固定提示，失败占用节流额度，不自动重试', async t => {
  let attempts = 0;
  const { set, call } = await fixture(t, { api: () => ({ ...api, matrixPrice: async () => {
    if (++attempts === 1) throw new LoginExpiredError('private-api', ['private-ret'], secret);
    throw new Error('/fake/path private-secret');
  } }) });
  assert.equal((await call('queryAvailableCourts', { date })).text, '登录状态失效，请联系服务所有者。');
  assert.match((await call('queryAvailableCourts', { date })).text, /频繁/);
  assert.equal(attempts, 1);
  set(noon + 3000);
  assert.equal((await call('queryAvailableCourts', { date })).text, '场馆查询失败。');
  assert.equal(attempts, 2);
});

test('取消和断开都中止等待，底层未结束时禁止并发，不缓存迟到响应', async t => {
  for (const disconnect of [false, true]) {
    const started = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<typeof matrix>();
    const { send, call, set, calls } = await fixture(t, { api: signal => ({ ...api, matrixPrice: () => {
      started.resolve(signal);
      return finish.promise;
    } }) });
    const controller = new AbortController();
    const pending = send(invoke('queryAvailableCourts', { date }, 'slow'), { signal: controller.signal });
    const signal = await started.promise;
    set(noon + 4000);
    assert.match((await call('getStadiumInfo')).text, /频繁/);
    const cancel = (requestId: string) => send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } });
    assert.equal((await cancel('other')).status, 202);
    assert.equal(signal.aborted, false);
    if (disconnect) {
      const aborted = once(signal, 'abort', { signal: AbortSignal.timeout(2000) });
      controller.abort();
      await assert.rejects(pending, { name: 'AbortError' });
      await aborted;
    } else {
      assert.equal((await cancel('slow')).status, 202);
      assert.equal((await pending).status, 204);
    }
    assert.equal(signal.aborted, true);
    assert.match((await call('getStadiumInfo')).text, /频繁/);
    assert.equal(calls(), 1);
    finish.resolve(matrix);
    assert.doesNotMatch((await call('queryAvailableCourts', { date })).text, /缓存/);
    assert.equal(calls(), 2);
  }
});

test('单次期限到达，即使假上游不理会取消也停止等待', { timeout: 9000 }, async t => {
  let observed: AbortSignal | undefined;
  const { call, calls } = await fixture(t, { api: signal => {
    observed = signal;
    return { ...api, stadiumDetail: () => new Promise(() => {}) };
  } });
  assert.deepEqual(await call('getStadiumInfo'), { error: true, text: '查询超时。' });
  assert.equal(observed?.aborted, true);
  assert.equal(calls(), 1);
});

test('超长库存拒绝整份结果，仍能用缓存按场地缩小范围', async t => {
  const time = (i: number) => `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`;
  const records = Array.from({ length: 20 }, (_, i) => ({
    name: i < 10 ? 'A' + (i + 1) : i < 17 ? 'B' + (i - 9) : 'V' + (i - 16), capacity: 1,
    rowList: Array.from({ length: 47 }, (_, j) => ({
      ...row, inventory: 0, startTime: time(j), endTime: time(j + 1), originPrice: 9999999,
    })),
  }));
  for (let i = 0; i < records.length; i++) {
    const r = records[i].rowList[i];
    r.endTime = r.endTime.slice(0, -2) + (i % 2 ? '01' : '31');
  }
  const { call, send } = await fixture(t, { api: () => ({ ...api, matrixPrice: async () => ({ records }) }) });
  const result = await send(invoke('queryAvailableCourts', { date }, 'x'.repeat(13000)));
  assert.ok(Buffer.byteLength(result.raw) <= 32 * 1024);
  assert.equal(result.body.result.isError, true);
  assert.match(result.body.result.content[0].text, /结果过长/);
  assert.match((await call('queryAvailableCourts', { date, court: 'B7' })).text, /缓存/);
});

function temporary(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-server-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of ['mcpServer', 'core', 'shared', 'config.ts', 'api.ts', 'mtop.ts', 'requestObservation.ts',
    'transport.ts', 'select.ts', 'util.ts']) {
    fs.cpSync(new URL('./' + file, import.meta.url), path.join(root, 'src', file), { recursive: true });
  }
  const write = (file: string, value: unknown) => fs.writeFileSync(path.join(root, file), JSON.stringify(value));
  write('package.json', { type: 'module' });
  const load = (name: string) => import(pathToFileURL(path.join(root, 'src/mcpServer', name + '.ts')).href);
  return { root, write, load };
}

test('默认关闭，拒绝不合格配置和启动参数，错误不带路径和内容，单纯导入不监听、不访问网络', async t => {
  const { root, write, load } = temporary(t);
  const listen = t.mock.method(http.Server.prototype, 'listen', () => { throw new Error('意外监听'); });
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('意外联网'); });
  const { loadServerConfig } = await load('config');
  const refused = () => assert.throws(loadServerConfig, { message: '只读 MCP 服务未启用或配置无效。' });
  const file = 'mcpServer.local.json';
  refused();
  fs.writeFileSync(path.join(root, file), '{"private-secret":');
  refused();
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, ['src/mcpServer/server.ts', ...args], { cwd: root, encoding: 'utf8', timeout: 4000 });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /只读 MCP 服务未启用或配置无效/);
    assert.ok(!result.stderr.includes(root));
    clean(result.stderr);
  };
  run();
  for (const input of [null, {}, [], ...[
    { enabled: false }, { enabled: undefined }, { enabled: 1 }, { host: '0.0.0.0' }, { other: 1 }, { port: null },
    { port: 0 }, { port: -1 }, { port: 65536 }, { port: 8790 }, { port: 8791 }, { port: 1024.5 }, { port: '9000' },
    { tools: undefined }, { tools: [] }, { tools: '*' }, { tools: ['*'] }, { tools: ['getStadiumInfo', 'createOrder'] },
    { tools: ['constructor'] }, { tools: ['getBookingRules', 'getBookingRules'] }, { bearerToken: undefined },
    { bearerToken: 'a'.repeat(31) }, { bearerToken: 'replace-with-a-random-32-byte-token' },
    { bearerToken: token + ' ' }, { bearerToken: token + '\n' }, { bearerToken: token + '汉' }, { bearerToken: token.repeat(10) },
  ].map(override => ({ ...config, ...override }))]) {
    write(file, input);
    refused();
  }
  write(file, config);
  assert.deepEqual(loadServerConfig(), { tools, bearerToken: token, port: 8792 });
  await load('server');
  assert.equal(listen.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
  run('--skip-pause');
  assert.equal(fs.existsSync(path.join(root, 'data')), false);
});

test('临时目录运行真实读取路径，缺配置不建目录，令牌过期只发一次且任何文件都不改变', async t => {
  const { root, load, write } = temporary(t);
  const { readSettings, venueApi } = await load('venue');
  const { createQueries } = await load('tools');
  const data = path.join(root, 'data');
  const requests: string[] = [];
  const responses = [
    { ret: ['FAIL_SYS_TOKEN_EXPIRED::private-expired'], c: 'private-new' },
    { ret: ['SUCCESS'], data: matrix },
    { ret: ['SUCCESS'], data: info },
  ];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push(new URL(url).pathname);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    assert.equal(new URL(url).searchParams.get('c'), 'private-old');
    return Response.json(responses.shift());
  });
  let now = noon;
  const queries = createQueries({ api: venueApi, settings: readSettings, now: () => now });
  const query = (args?: unknown) => queries.query(args, AbortSignal.timeout(2000));
  assert.match(queries.rules().text, /开抢/);
  assert.match((await query({ date })).text, /登录状态失效/);
  assert.equal(fs.existsSync(data), false);
  assert.equal(requests.length, 0);
  fs.mkdirSync(data);
  write('data/credentials.json', { xCentreToken: 'private-login', c: 'private-old', altySsoToken: 'private-sso' });
  write('data/config.json', settings);
  const snapshot = () => fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).map(file => {
    const target = path.join(root, file);
    const stat = fs.statSync(target);
    return [file, stat.mtimeMs, stat.isFile() ? fs.readFileSync(target, 'utf8') : ''];
  });
  const before = snapshot();
  assert.match(queries.rules().text, /原价上限 ¥456\.78/);
  now += 3000;
  assert.equal((await query({ date })).text, '登录状态失效，请联系服务所有者。');
  assert.equal(requests.length, 1);
  now += 3000;
  const result = await query({ date });
  assert.match(result.text, /B7/);
  clean(result.text);
  now += 3000;
  assert.match((await query()).text, /测试羽毛球馆/);
  assert.deepEqual(requests.map(p => p.split('/')[2]), [
    'mtop.sports.centre.c.reserve.matrix.price', 'mtop.sports.centre.c.reserve.matrix.price', 'mtop.sports.centre.c.front.get.stadium.detail',
  ]);
  assert.deepEqual(snapshot(), before);
  write('data/config.json', { ...settings, release: { ...settings.release, time: '12:00:00' } });
  assert.equal((await query({ date })).text, '抢场时段暂停查询');
  for (const release of [null, { time: '24:00:00' }, { tzOffset: '+15:00' }, { tzOffset: [] }, { daysBefore: -1 }]) {
    write('data/config.json', { ...settings, release });
    await assert.rejects(query({ date }));
  }
  assert.equal(requests.length, 3);
});

test('入口启动时恢复证书校验，不受终端里的 NODE_TLS_REJECT_UNAUTHORIZED=0 影响', t => {
  const { root } = temporary(t);
  const { stderr } = spawnSync(process.execPath, [
    '--import', 'data:text/javascript,process.on("exit",()=>console.error("tls="+process.env.NODE_TLS_REJECT_UNAUTHORIZED))',
    'src/mcpServer/server.ts',
  ], { encoding: 'utf8', timeout: 10_000, env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: '0' }, cwd: root });
  assert.match(stderr, /tls=undefined/);
});
