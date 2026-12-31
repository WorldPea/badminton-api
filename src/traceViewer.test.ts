import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { TraceOutcome } from './core/types.ts';
import {
  InvalidTraceDateError,
  isValidTraceDate,
  listTraceDates,
  parseTraceLine,
  readTraceDay,
  readTraceEvents,
  summarizeTraceDay,
  TRACE_OUTCOMES,
} from './trace/reader.ts';
import {
  DEFAULT_VIEWER_PORT,
  isAllowedHost,
  isAllowedOrigin,
  parseViewerArgs,
  startTraceViewer,
} from './trace/viewer.ts';

function tempDir(t: TestContext, prefix = 'trace-viewer-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function rawRequest(
  port: number,
  reqPath: string,
  options: { method?: string; headers?: Record<string, string | undefined> } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('日期校验拒绝非法日期和路径穿越', () => {
  assert.equal(isValidTraceDate('2026-12-22'), true);
  assert.equal(isValidTraceDate('2024-02-29'), true);
  for (const bad of [
    '',
    '2026-02-29',
    '2026-02-31',
    '2026-13-01',
    '2026-00-10',
    '2026-12-22.jsonl',
    '../2026-12-22',
    '2026-12-22/..',
    '2026-12-2',
    '2026/12/22',
  ]) {
    assert.equal(isValidTraceDate(bad), false, bad);
  }
});

test('parseTraceLine 严格按白名单提取字段，丢弃所有未知字段并拒绝畸形事件', () => {
  const modelEvent = parseTraceLine(JSON.stringify({
    requestId: 'req-001',
    at: '2026-12-22T02:30:01.200Z',
    ms: 812,
    type: 'model',
    round: 1,
    outcome: 'ok',
    tool: 'searchNotes',
    usage: { inputTokens: 310, outputTokens: 0, totalTokens: 310, secret: 'sk-leak' },
    model: 'private-model-name',
    apiKey: 'sk-should-drop',
    prompt: '私密提示词',
    filePath: '/Users/secret/file',
    extra: { nested: true },
  }));
  assert.deepEqual(modelEvent, {
    requestId: 'req-001',
    at: '2026-12-22T02:30:01.200Z',
    ms: 812,
    type: 'model',
    round: 1,
    outcome: 'ok',
    tool: 'searchNotes',
    usage: { inputTokens: 310, outputTokens: 0 },
  });
  assert.doesNotMatch(JSON.stringify(modelEvent), /private-model|sk-should-drop|sk-leak|私密|filePath|totalTokens/);

  const diagEvent = parseTraceLine(JSON.stringify({
    requestId: 'req-001',
    at: '2026-12-22T02:30:01.200Z',
    ms: 15,
    type: 'model',
    round: 1,
    outcome: 'unavailable',
    status: 429,
    reason: 'http_status',
  }));
  assert.equal(diagEvent?.type === 'model' && diagEvent.status, 429);
  assert.equal(diagEvent?.type === 'model' && diagEvent.reason, 'http_status');
  // 非法 status 或未列入白名单的 reason 均被拒绝
  assert.equal(parseTraceLine(JSON.stringify({
    requestId: 'req-001', at: '2026-12-22T02:30:01.200Z', ms: 15, type: 'model', round: 1, outcome: 'unavailable', status: 999,
  })), null);
  assert.equal(parseTraceLine(JSON.stringify({
    requestId: 'req-001', at: '2026-12-22T02:30:01.200Z', ms: 15, type: 'model', round: 1, outcome: 'bad_reply', reason: 'private-leak',
  })), null);

  // tool 事件丢弃 usage 与 rounds，request 事件允许 rounds=0 且丢弃 tool/usage
  const toolEvent = parseTraceLine(JSON.stringify({
    requestId: 'req-001',
    at: '2026-12-22T02:30:01.210Z',
    ms: 10,
    type: 'tool',
    round: 1,
    outcome: 'tool_error',
    tool: 'queryAvailableCourts',
    usage: { inputTokens: 99 },
    args: { secret: 1 },
  }));
  assert.deepEqual(toolEvent, {
    requestId: 'req-001',
    at: '2026-12-22T02:30:01.210Z',
    ms: 10,
    type: 'tool',
    round: 1,
    outcome: 'tool_error',
    tool: 'queryAvailableCourts',
  });

  const reqEvent = parseTraceLine(JSON.stringify({
    requestId: 'req-002',
    at: '2026-12-22T02:31:00.000Z',
    ms: 2,
    type: 'request',
    rounds: 0,
    outcome: 'invalid_input',
    tool: 'shouldDrop',
    usage: { inputTokens: 5 },
  }));
  assert.deepEqual(reqEvent, {
    requestId: 'req-002',
    at: '2026-12-22T02:31:00.000Z',
    ms: 2,
    type: 'request',
    rounds: 0,
    outcome: 'invalid_input',
  });

  // 畸形与越界记录返回 null
  for (const invalid of [
    '{broken',
    'null',
    '[]',
    JSON.stringify({ requestId: '', at: '2026-12-22T00:00:00Z', ms: 1, type: 'request', rounds: 0, outcome: 'ok' }),
    JSON.stringify({ requestId: '../bad', at: '2026-12-22T00:00:00Z', ms: 1, type: 'request', rounds: 0, outcome: 'ok' }),
    JSON.stringify({ requestId: 'r1', at: 'not-a-date', ms: 1, type: 'request', rounds: 0, outcome: 'ok' }),
    JSON.stringify({ requestId: 'r1', at: '2026-12-22T00:00:00Z', ms: -1, type: 'request', rounds: 0, outcome: 'ok' }),
    JSON.stringify({ requestId: 'r1', at: '2026-12-22T00:00:00Z', ms: 1.5, type: 'request', rounds: 0, outcome: 'ok' }),
    JSON.stringify({ requestId: 'r1', at: '2026-12-22T00:00:00Z', ms: 1, type: 'request', rounds: 0, outcome: 'unknown' }),
    JSON.stringify({ requestId: 'r1', at: '2026-12-22T00:00:00Z', ms: 1, type: 'model', round: 0, outcome: 'ok' }),
    JSON.stringify({ requestId: 'r1', at: '2026-12-22T00:00:00Z', ms: 1, type: 'tool', round: 1, outcome: 'ok' }),
    JSON.stringify({ requestId: 'r1', at: '2026-12-22T00:00:00Z', ms: 1, type: 'model', round: 1, outcome: 'ok', usage: 'bad' }),
    JSON.stringify({ requestId: 'r1', at: '2026-12-22T00:00:00Z', ms: 1, type: 'model', round: 1, outcome: 'ok', usage: { inputTokens: -1 } }),
    JSON.stringify({ requestId: 'r1', at: '2026-12-22T00:00:00Z', ms: 1, type: 'other', rounds: 1, outcome: 'ok' }),
  ]) {
    assert.equal(parseTraceLine(invalid), null, invalid);
  }
});

test('reader 稳妥处理缺失目录、符号链接、坏行、半行、超大行与超大文件', async (t) => {
  const root = tempDir(t);
  const missing = path.join(root, 'does-not-exist');
  assert.deepEqual(await listTraceDates(missing), []);
  const missingReport = await readTraceDay(missing, '2026-12-22');
  assert.equal(missingReport.exists, false);
  assert.equal(missingReport.summary.requests, 0);

  // 路径穿越抛出 InvalidTraceDateError
  await assert.rejects(readTraceDay(root, '../2026-12-22'), InvalidTraceDateError);
  await assert.rejects(readTraceDay(root, '2026-02-31'), InvalidTraceDateError);

  const traceDir = path.join(root, 'traces');
  fs.mkdirSync(traceDir);
  const secretFile = path.join(root, 'secret.jsonl');
  fs.writeFileSync(
    secretFile,
    JSON.stringify({ requestId: 'secret-req', at: '2026-12-20T00:00:00Z', ms: 5, type: 'request', rounds: 1, outcome: 'ok' }) + '\n',
  );

  // 目录内放正常日期文件、符号链接日期文件、非法文件名和同名子目录
  const validLine1 = JSON.stringify({
    requestId: 'r1', at: '2026-12-22T01:00:00.000Z', ms: 200, type: 'model', round: 1, outcome: 'ok',
    tool: 'searchNotes', usage: { inputTokens: 100, outputTokens: 20 }, model: 'leak-model',
  });
  const validLine2 = JSON.stringify({
    requestId: 'r1', at: '2026-12-22T01:00:00.050Z', ms: 50, type: 'tool', round: 1, outcome: 'ok', tool: 'searchNotes',
  });
  const validLine3 = JSON.stringify({
    requestId: 'r1', at: '2026-12-22T01:00:00.260Z', ms: 260, type: 'request', rounds: 1, outcome: 'ok',
  });
  const oversizedBadLine = '{"requestId":"big","padding":"' + 'x'.repeat(2000) + '"}';
  const halfTail = '{"requestId":"r2","at":"2026-12-22T01:01:00.000Z","ms":10,"type":"mod';

  fs.writeFileSync(
    path.join(traceDir, '2026-12-22.jsonl'),
    [validLine1, '{bad-json', validLine2, oversizedBadLine, '{"type":"request"}', validLine3, ''].join('\n') + halfTail,
  );
  fs.writeFileSync(path.join(traceDir, '2026-12-21.jsonl'), '');
  fs.writeFileSync(path.join(traceDir, 'not-a-date.jsonl'), validLine3 + '\n');
  fs.writeFileSync(path.join(traceDir, '2026-02-31.jsonl'), validLine3 + '\n');
  fs.mkdirSync(path.join(traceDir, '2026-12-19.jsonl'));
  fs.symlinkSync(secretFile, path.join(traceDir, '2026-12-20.jsonl'));

  // 符号链接目录也拒绝
  const symlinkDir = path.join(root, 'traces-link');
  fs.symlinkSync(traceDir, symlinkDir);
  assert.deepEqual(await listTraceDates(symlinkDir), []);
  assert.equal((await readTraceDay(symlinkDir, '2026-12-22')).exists, false);

  // 正常目录只列出真实日期文件，忽略符号链接、目录和非法文件名
  assert.deepEqual(await listTraceDates(traceDir), ['2026-12-22', '2026-12-21']);
  assert.equal((await readTraceDay(traceDir, '2026-12-20')).exists, false);

  // 坏行计数、超大行跳过、半行安全忽略
  const res = await readTraceEvents(traceDir, '2026-12-22', { maxLineBytes: 512 });
  assert.equal(res.exists, true);
  assert.equal(res.events.length, 3);
  assert.equal(res.stats.validEvents, 3);
  assert.equal(res.stats.corruptLines, 3);
  assert.equal(res.stats.incompleteTail, true);
  assert.equal(res.stats.truncated, false);

  // 超大文件截断保护：只读 maxFileBytes 内完整行，标记 truncated
  const bigFile = path.join(traceDir, '2026-12-23.jsonl');
  const lines = Array.from({ length: 40 }, (_, i) =>
    JSON.stringify({
      requestId: `bulk-${i}`,
      at: `2026-12-23T00:00:${String(i).padStart(2, '0')}.000Z`,
      ms: 100 + i,
      type: 'request',
      rounds: 1,
      outcome: 'ok',
    }),
  ).join('\n') + '\n';
  fs.writeFileSync(bigFile, lines);
  const truncated = await readTraceEvents(traceDir, '2026-12-23', { maxFileBytes: 600 });
  assert.equal(truncated.exists, true);
  assert.equal(truncated.stats.truncated, true);
  assert.ok(truncated.events.length > 0 && truncated.events.length < 40);
});

test('汇总口径：成功率、outcome 分布、工具平均与 P95 耗时、token 缺失为 null 而非 0', () => {
  const events: Parameters<typeof summarizeTraceDay>[1] = [];

  // 20 次 toolA 执行，耗时 10..200（步长 10），其中第 20 次为 tool_error
  for (let i = 1; i <= 20; i++) {
    const id = `req-a-${i}`;
    const sec = String(i).padStart(2, '0');
    const isErr = i === 20;
    events.push(
      // model 耗时故意设大（1000ms），验证工具耗时不混入 model 耗时
      { requestId: id, at: `2026-12-22T01:00:${sec}.100Z`, ms: 1000, type: 'model', round: 1, outcome: 'ok', tool: 'toolA' },
      { requestId: id, at: `2026-12-22T01:00:${sec}.300Z`, ms: i * 10, type: 'tool', round: 1, outcome: isErr ? 'tool_error' : 'ok', tool: 'toolA' },
      { requestId: id, at: `2026-12-22T01:00:${sec}.400Z`, ms: 1000 + i * 10, type: 'request', rounds: 1, outcome: isErr ? 'tool_error' : 'ok' },
    );
  }
  // 1 条带 0 token 的直接回复请求（验证 0 不会被当成 null）
  events.push(
    { requestId: 'req-zero', at: '2026-12-22T02:00:00.100Z', ms: 120, type: 'model', round: 1, outcome: 'ok', usage: { inputTokens: 0, outputTokens: 0 } },
    { requestId: 'req-zero', at: '2026-12-22T02:00:00.200Z', ms: 125, type: 'request', rounds: 1, outcome: 'ok' },
  );
  // 1 条未进入模型的 invalid_input 请求
  events.push(
    { requestId: 'req-invalid', at: '2026-12-22T02:01:00.000Z', ms: 2, type: 'request', rounds: 0, outcome: 'invalid_input' },
  );
  // 1 条未结束请求（缺少 request 事件，仅上报了 inputTokens，outputTokens 缺失）
  events.push(
    { requestId: 'req-inflight', at: '2026-12-22T02:02:00.000Z', ms: 500, type: 'model', round: 1, outcome: 'ok', tool: 'toolB', usage: { inputTokens: 88 } },
  );

  const report = summarizeTraceDay('2026-12-22', events, {
    totalLines: events.length,
    validEvents: events.length,
    corruptLines: 0,
    incompleteTail: false,
    truncated: false,
  });

  // 共 23 条请求：19 (toolA ok) + 1 (req-zero ok) = 20 ok；1 tool_error；1 invalid_input；1 incomplete
  assert.equal(report.summary.requests, 23);
  assert.equal(report.summary.completedRequests, 22);
  assert.equal(report.summary.incompleteRequests, 1);
  assert.equal(report.summary.okRequests, 20);
  assert.equal(report.summary.okRate, 20 / 23);
  assert.deepEqual(report.summary.outcomes, { ok: 20, invalid_input: 1, tool_error: 1 });

  // 工具统计仅统计 type=tool：toolB 未执行 tool 步骤不进入 tools 表
  assert.equal(report.tools.length, 1);
  assert.deepEqual(report.tools[0], {
    tool: 'toolA',
    count: 20,
    okCount: 19,
    errorCount: 1,
    avgMs: 105, // (10 + 200) / 2
    p95Ms: 190, // ceil(20 * 0.95) - 1 = 18 -> 19th item = 190
    maxMs: 200,
  });

  // Token 汇总：22 次 model 调用，输入上报 2 次 (0 + 88 = 88)，输出上报 1 次 (0)
  assert.deepEqual(report.summary.tokens, {
    modelCalls: 22,
    inputTokens: 88,
    outputTokens: 0,
    inputReported: 2,
    inputMissing: 20,
    outputReported: 1,
    outputMissing: 21,
  });

  // 全缺失 token 的单条请求：inputTokens 与 outputTokens 必须为 null（不可当 0）
  const reqA1 = report.requests.find(r => r.requestId === 'req-a-1');
  assert.ok(reqA1);
  assert.equal(reqA1.usage.inputTokens, null);
  assert.equal(reqA1.usage.outputTokens, null);

  // 明确返回 0 的请求保持 0
  const reqZero = report.requests.find(r => r.requestId === 'req-zero');
  assert.ok(reqZero);
  assert.equal(reqZero.usage.inputTokens, 0);
  assert.equal(reqZero.usage.outputTokens, 0);

  // 未结束请求标记 completed=false, outcome=null, ms=null
  const reqInflight = report.requests.find(r => r.requestId === 'req-inflight');
  assert.ok(reqInflight);
  assert.equal(reqInflight.completed, false);
  assert.equal(reqInflight.outcome, null);
  assert.equal(reqInflight.ms, null);
  assert.equal(reqInflight.usage.inputTokens, 88);
  assert.equal(reqInflight.usage.outputTokens, null);
});

test('每种 outcome 在读取白名单、页面文案和文档里都有对应项，用户中断单独统计', () => {
  // 类型里新增取值而这里没有补上时，类型检查会报错。
  const all: Record<TraceOutcome, true> = {
    ok: true, invalid_input: true, unavailable: true, bad_reply: true, timeout: true, tool_error: true, limit: true, error: true, aborted: true,
  };
  const read = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
  const labels = [...read('./trace/page/app.js').matchAll(/^    (\w+): \{ label: '([^']+)', tone: /gm)].map(m => m[1]);
  const documented = read('../docs/tracing.md').split('| `outcome` | 含义 |')[1].split('\n\n')[0];
  assert.deepEqual([...TRACE_OUTCOMES].sort(), Object.keys(all).sort());
  for (const outcome of TRACE_OUTCOMES) {
    assert.ok(labels.includes(outcome), outcome);
    assert.ok(documented.includes('| `' + outcome + '` |'), outcome);
  }

  const events = (['ok', 'aborted', 'error'] as const).map((outcome, i) => parseTraceLine(JSON.stringify({
    requestId: 'r' + i, at: '2026-12-22T01:00:00.000Z', ms: 5, type: 'request', rounds: 1, outcome,
  }))!);
  const { summary } = summarizeTraceDay('2026-12-22', events, { totalLines: 3, parsedLines: 3 } as never);
  assert.deepEqual(summary.outcomes, { ok: 1, error: 1, aborted: 1 });
});

test('命令行参数解析避开 8790 且拒绝非法参数', () => {
  assert.notEqual(DEFAULT_VIEWER_PORT, 8790);
  assert.equal(parseViewerArgs([]).port, DEFAULT_VIEWER_PORT);
  assert.equal(parseViewerArgs(['--port', '8899', '--dir', '/tmp/traces']).port, 8899);
  assert.equal(parseViewerArgs(['--port=8899', '--dir=/tmp/traces']).dir, path.resolve('/tmp/traces'));
  assert.throws(() => parseViewerArgs(['--port', 'abc']));
  assert.throws(() => parseViewerArgs(['--port', '70000']));
  assert.throws(() => parseViewerArgs(['--dir']));
  assert.throws(() => parseViewerArgs(['--host', '0.0.0.0']));
});

test('Host 与 Origin 校验仅放行当前端口本机回环地址', () => {
  assert.equal(isAllowedHost('127.0.0.1:8791', 8791), true);
  assert.equal(isAllowedHost('LOCALHOST:8791', 8791), true);
  assert.equal(isAllowedHost('evil.test:8791', 8791), false);
  assert.equal(isAllowedHost('127.0.0.1:8790', 8791), false);
  assert.equal(isAllowedHost('127.0.0.1', 8791), false);
  assert.equal(isAllowedHost('[::1]:8791', 8791), false);
  assert.equal(isAllowedHost(undefined, 8791), false);

  assert.equal(isAllowedOrigin(undefined, 8791), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:8791', 8791), true);
  assert.equal(isAllowedOrigin('http://localhost:8791', 8791), true);
  assert.equal(isAllowedOrigin('https://evil.test', 8791), false);
  assert.equal(isAllowedOrigin('http://127.0.0.1:8790', 8791), false);
});

test('独立 HTTP 查看器：仅 GET、校验 Host、安全响应头、不泄露路径和未知字段', async (t) => {
  const dir = tempDir(t, 'secret-trace-dir-name-');
  const outsideSecret = path.join(os.tmpdir(), `trace-outside-${Date.now()}.txt`);
  fs.writeFileSync(outsideSecret, 'TOP_SECRET_FILE_CONTENT\n');
  t.after(() => fs.rmSync(outsideSecret, { force: true }));

  fs.symlinkSync(outsideSecret, path.join(dir, '2026-12-20.jsonl'));
  fs.writeFileSync(
    path.join(dir, '2026-12-22.jsonl'),
    [
      JSON.stringify({
        requestId: 'http-req-1',
        at: '2026-12-22T03:00:00.100Z',
        ms: 350,
        type: 'model',
        round: 1,
        outcome: 'ok',
        tool: 'listTasks',
        usage: { inputTokens: 150, outputTokens: 30, secretUsage: 'drop-me' },
        model: 'secret-gpt-model',
        apiKey: 'sk-live-secret',
        configPath: '/Users/private/agent.local.json',
      }),
      JSON.stringify({
        requestId: 'http-req-1',
        at: '2026-12-22T03:00:00.130Z',
        ms: 30,
        type: 'tool',
        round: 1,
        outcome: 'ok',
        tool: 'listTasks',
      }),
      JSON.stringify({
        requestId: 'http-req-1',
        at: '2026-12-22T03:00:00.390Z',
        ms: 390,
        type: 'request',
        rounds: 1,
        outcome: 'ok',
      }),
      'corrupt-line',
    ].join('\n') + '\n',
  );

  const { server, port } = await startTraceViewer({ port: 0, dir });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));

  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  assert.equal(addr.address, '127.0.0.1');

  // 1. 静态资源与安全头
  for (const [reqPath, expectedType] of [
    ['/', 'text/html; charset=utf-8'],
    ['/style.css', 'text/css; charset=utf-8'],
    ['/theme.js', 'text/javascript; charset=utf-8'],
    ['/app.js', 'text/javascript; charset=utf-8'],
  ]) {
    const res = await rawRequest(port, reqPath, { headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(res.status, 200, reqPath);
    assert.equal(res.headers['content-type'], expectedType);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.match(String(res.headers['content-security-policy']), /default-src 'none'/);
    assert.doesNotMatch(String(res.headers['content-security-policy']), /unsafe-inline/);
  }

  // 2. 日期列表与当日汇总不泄露路径、模型、密钥或未知字段
  const datesRes = await rawRequest(port, '/api/dates', { headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(datesRes.status, 200);
  assert.deepEqual(JSON.parse(datesRes.body), { dates: ['2026-12-22'] });

  const dayRes = await rawRequest(port, '/api/day?date=2026-12-22', { headers: { Host: `localhost:${port}` } });
  assert.equal(dayRes.status, 200);
  assert.equal(dayRes.headers['cache-control'], 'no-store');
  assert.equal(dayRes.headers['x-content-type-options'], 'nosniff');
  assert.doesNotMatch(dayRes.body, /secret-trace-dir-name|secret-gpt-model|sk-live-secret|agent\.local|drop-me/);
  const dayData = JSON.parse(dayRes.body);
  assert.equal(dayData.summary.requests, 1);
  assert.equal(dayData.stats.corruptLines, 1);

  // 3. 路径穿越、非法日期、符号链接、不存在日期均安全拒绝且不泄露路径
  for (const [reqPath, expectedStatus] of [
    ['/api/day', 400],
    ['/api/day?date=../secret', 400],
    ['/api/day?date=2026-02-31', 400],
    ['/api/day?date=2026-12-20', 404],
    ['/api/day?date=2026-12-25', 404],
    ['/package.json', 404],
    ['/../viewer.ts', 404],
  ] as [string, number][]) {
    const res = await rawRequest(port, reqPath, { headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(res.status, expectedStatus, reqPath);
    assert.doesNotMatch(res.body, /secret-trace-dir-name|TOP_SECRET_FILE_CONTENT/);
  }

  // 4. 非 GET 方法一律 405
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD']) {
    const res = await rawRequest(port, '/api/dates', { method, headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.allow, 'GET');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  }

  // 5. DNS 重绑定 / 非法 Host / 跨站 Origin 一律 403
  for (const headers of [
    { Host: `evil.rebind.test:${port}` },
    { Host: `127.0.0.1:${port + 1}` },
    { Host: `[::1]:${port}` },
    { Host: `127.0.0.1:${port}`, Origin: 'https://evil.test' },
  ]) {
    const res = await rawRequest(port, '/api/dates', { headers });
    assert.equal(res.status, 403, JSON.stringify(headers));
    assert.equal(res.headers['cache-control'], 'no-store');
  }
});

test('前端静态文件不使用 innerHTML，不引入外部资源，不含内联脚本或样式', () => {
  const pageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'trace/page');
  for (const file of fs.readdirSync(pageDir)) {
    const content = fs.readFileSync(path.join(pageDir, file), 'utf8');
    assert.doesNotMatch(content, /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/, file);
    assert.doesNotMatch(content, /https?:\/\//i, file);
    if (file.endsWith('.html')) {
      assert.doesNotMatch(content, /<script(?![^>]*\bsrc=)[^>]*>/i, file);
      assert.doesNotMatch(content, /\bstyle\s*=/i, file);
    }
  }
});

test('订场服务的静态资源白名单不会提供追踪后台页面，客户页面不含后台链接', async (t) => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const htmlFile of ['public/index.html', 'public/assistant.html']) {
    const content = fs.readFileSync(path.join(root, htmlFile), 'utf8');
    assert.doesNotMatch(content, /trace\/viewer|agent-traces|8791|\/trace\b/i, htmlFile);
  }

  // 在隔离临时目录启动真实 src/server.ts（随机端口），验证订场服务的静态白名单拒绝追踪后台路径
  const dir = tempDir(t, 'booking-whitelist-');
  const src = path.join(dir, 'src');
  fs.cpSync(path.dirname(fileURLToPath(import.meta.url)), src, {
    recursive: true,
    filter: f => !f.endsWith('.test.ts'),
  });
  fs.cpSync(path.join(root, 'public'), path.join(dir, 'public'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');

  let server!: http.Server;
  const listen = http.Server.prototype.listen;
  const intercept = t.mock.method(http.Server.prototype, 'listen', function (this: http.Server) {
    server = this;
    return listen.call(this, { port: 0, host: '127.0.0.1' });
  });
  t.mock.method(console, 'log', t.diagnostic.bind(t));
  await import(path.join(src, 'server.ts'));
  intercept.mock.restore();
  if (!server.listening) await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));

  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  const home = await rawRequest(addr.port, '/', { headers: { Host: `127.0.0.1:${addr.port}` } });
  assert.equal(home.status, 200);

  for (const blockedPath of [
    '/trace',
    '/trace.html',
    '/trace/index.html',
    '/trace/page/index.html',
    '/viewer.html',
    '/theme.js',
    '/../src/trace/page/index.html',
    '/api/dates',
    '/api/day?date=2026-12-22',
  ]) {
    const res = await rawRequest(addr.port, blockedPath, { headers: { Host: `127.0.0.1:${addr.port}` } });
    assert.equal(res.status, 404, `订场服务不应提供 ${blockedPath}`);
  }
});
