import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import http2 from 'node:http2';
import { test } from 'node:test';
import { fetchTransport, H2Pool } from './transport.ts';

async function listen(server: http.Server | http2.Http2Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return 'http://127.0.0.1:' + addr.port;
}

test('H2 只在请求体完成写入后通知一次，通知异常不影响仍在等待的建单', async t => {
  const server = http2.createServer();
  server.on('session', session => t.after(() => session.destroy()));
  t.after(() => { server.close(); });
  const pool = new H2Pool(await listen(server));
  const incoming = once(server, 'stream');
  const sent = Promise.withResolvers<void>();
  let calls = 0;
  // 超过初始流控窗口，在服务端开始读取前，客户端还不能把请求体写完。
  const body = 'x'.repeat(256 * 1024);
  const order = pool.request('/order', {
    method: 'POST', headers: {}, body, timeoutMs: 1500,
    onSent() { calls++; sent.resolve(); throw new Error('预取不可用'); },
  });
  const [stream] = await incoming;
  assert.equal(calls, 0);
  let bytes = 0;
  stream.on('data', (chunk: Buffer) => { bytes += chunk.length; });
  await Promise.race([Promise.all([once(stream, 'end'), sent.promise]), order]);
  assert.equal(bytes, body.length);
  assert.equal(calls, 1);
  stream.end('ok');
  assert.equal((await order).text, 'ok');

  server.once('stream', s => s.end('ok'));
  await pool.request('/read', { method: 'GET', headers: {}, timeoutMs: 1500, onSent() { calls++; } });
  assert.equal(calls, 1);
});

test('H2 请求体未写完即超时，不启动预取', async t => {
  const server = http2.createServer();
  server.on('session', session => t.after(() => session.destroy()));
  t.after(() => { server.close(); });
  const pool = new H2Pool(await listen(server));
  let calls = 0;
  await assert.rejects(pool.request('/order', {
    method: 'POST', headers: {}, body: 'x'.repeat(256 * 1024), timeoutMs: 50, onSent() { calls++; },
  }), { name: 'TimeoutError' });
  assert.equal(calls, 0);
});

test('fetch 预取可在途取消，仍有超时保护，禁止重定向且不触发发送通知', async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') res.writeHead(302, { location: '/end' }).end();
    if (req.url === '/end') res.end('ok');
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = await listen(server);
  let calls = 0;
  const request = { method: 'GET' as const, headers: {}, timeoutMs: 1500, onSent() { calls++; } };
  const controller = new AbortController();
  const incoming = once(server, 'request');
  const read = fetchTransport(origin, { ...request, signal: controller.signal });
  await incoming;
  controller.abort();
  await assert.rejects(read, { name: 'AbortError' });
  const signal = new AbortController().signal;
  await assert.rejects(fetchTransport(origin, { ...request, signal, timeoutMs: 30 }), { name: 'TimeoutError' });
  await assert.rejects(fetchTransport(origin + '/redirect', { ...request, signal }), TypeError);
  await fetchTransport(origin + '/end', { ...request, method: 'POST', body: 'order' });
  assert.equal(calls, 0);
});

test('库存预取收到限流或认证拒绝后，响应体卡住也不能当成可继续的超时', async t => {
  const server = http.createServer((req, res) => {
    res.writeHead(Number(req.url?.slice(1)));
    res.write('{');
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = await listen(server);
  for (const status of [200, 429, 401, 403]) {
    const read = fetchTransport(origin + '/' + status, {
      method: 'GET', headers: {}, timeoutMs: 500, signal: AbortSignal.timeout(150),
    });
    if (status === 200) await assert.rejects(read, { name: 'TimeoutError' });
    else await assert.rejects(read, new RegExp('HTTP ' + status));
  }
});
