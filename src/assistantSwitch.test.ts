import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { DEFAULT_CONFIG } from './config.ts';
import { createBookingAssistant } from './modules/badminton/agent/assistant.ts';
import { agentSettings } from './modules/badminton/agent/client.ts';
import type { AgentReply } from './modules/badminton/agent/types.ts';
import type { Task } from './scheduler.ts';

const now = Date.parse('2026-12-27T09:00:00+08:00');
const id = 'switch-demo-session';
const config = { baseUrl: 'https://offline.invalid', model: 'offline', apiKey: 'private-demo' };
const plan = { date: '2026-12-29', window: ['14:00', '16:00'], courts: ['B7', 'B6'], courtsNeeded: 2, maxPrice: 400 };
const user = (content: string) => ({ role: 'user', content });
const start = user('后天 14 到 16 点，按 B7、B6 要两块，原价上限 400 元，帮我捡漏');
const change = user('捡漏间隔改成 15 秒');
const history = [start, { role: 'assistant', content: '捡漏，2026-12-29，14:00–16:00，B7 › B6，2 块，原价上限 400 元' }];
const watch = { ...plan, operation: 'new', mode: 'watch', watchText: '帮我捡漏' };
function call(name: string, args: object) {
  const entry = { id: 'one', type: 'function', function: { name, arguments: JSON.stringify(args) } };
  return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [entry] } }] });
}

for (const version of ['legacy', 'plan'] as const) {
  test(`${version} 网页会话使用固定场馆时间，手改原价后只改间隔无需模型和场馆`, async () => {
    const app = createBookingAssistant(version, () => now);
    const unexpected = () => assert.fail('不应读取模型配置、请求模型或访问场馆');
    const reads = { matrix: unexpected, quote: unexpected };
    const first = await app.reply(id, () => agentSettings(config), DEFAULT_CONFIG, [start], {
      reads, send: async () => version === 'plan' ? call('planBooking', watch) : call('prepareWatchTask', plan),
    });
    assert.ok(first.action === 'watch');
    assert.equal(first.params.date, plan.date);
    await app.editMaxPrice(id, DEFAULT_CONFIG, 380);
    const next = await app.reply(id, unexpected, DEFAULT_CONFIG, [...history, change], { reads, send: unexpected });
    assert.ok(next.action === 'watch');
    assert.deepEqual(next.params, { ...first.params, maxPrice: 380, intervalMs: 15000 });
  });
}

// 只在临时副本里恢复合成任务，冻结时钟在预检之前。模型请求全程拦截，未提供任何场馆凭据。
test('旧版、候选失败和回退依次隔离，任务只恢复一次，订单与金额不动', async t => {
  t.mock.method(console, 'log', t.diagnostic.bind(t));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-switch-'));
  const env = process.env.BADMINTON_ASSISTANT;
  t.after(() => {
    if (env === undefined) delete process.env.BADMINTON_ASSISTANT;
    else process.env.BADMINTON_ASSISTANT = env;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const src = path.join(root, 'src');
  fs.cpSync(import.meta.dirname, src, { recursive: true, filter: file => !file.endsWith('.test.ts') });
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module","version":"0.1.0"}');
  fs.writeFileSync(path.join(root, 'agent.local.json'), JSON.stringify(config));
  fs.mkdirSync(path.join(root, 'data'));
  const file = path.join(root, 'data/tasks.json');
  const orders = path.join(root, 'data/orders.jsonl');
  const task: Task = {
    id: 'saved', status: 'waiting', createdAt: now - 1000, date: '2026-12-30', releaseAt: now + 3600_000,
    releaseText: '测试开售', mode: 'release', plan: { windows: [['16:00', '18:00']], courts: ['B4', 'B7', 'B6'], courtsNeeded: 2 },
    confirm: true, accountKey: 'private-fixture', mobile: '', maxPrice: 49000, cardPay: true, maxCardPayment: 39000,
    timeoutMs: 10000, intervalMs: 300, attempts: 0, logs: [],
  };
  fs.writeFileSync(file, JSON.stringify([task]));
  const savedOrder = '{"orderId":"synthetic","status":"PAID"}\n';
  fs.writeFileSync(orders, savedOrder);
  const { createBadmintonModule } = await import(pathToFileURL(path.join(src, 'modules/badminton/index.ts')).href) as typeof import('./modules/badminton/index.ts');
  const { Replay } = await import(pathToFileURL(path.join(src, 'replay.ts')).href) as typeof import('./replay.ts');
  const replay = t.mock.method(Replay.prototype, 'add', () => {});
  const requests: string[] = [];
  let result: () => Response | Promise<Response>;
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    assert.equal(url.hostname, 'offline.invalid');
    const { tools } = JSON.parse(String(options.body));
    requests.push(tools.some((tool: any) => tool.function.name === 'planBooking') ? 'plan' : 'legacy');
    return result();
  });
  const url = new URL('http://localhost/');
  let previousId: string | undefined;
  for (const [i, version] of ['legacy', undefined, 'legacy'].entries()) {
    if (!version) delete process.env.BADMINTON_ASSISTANT;
    else process.env.BADMINTON_ASSISTANT = version;
    const mod = createBadmintonModule();
    const runtime = mod.prepare!();
    // 改动环境变量不能在同一服务里悄悄换协议。
    process.env.BADMINTON_ASSISTANT = version === 'legacy' ? 'plan' : 'legacy';
    const send = (messages: unknown[], session: string) => mod.reply(messages, session) as Promise<AgentReply>;
    const route = (key: string, fields: Record<string, unknown>) => mod.routes![key](fields, url);
    runtime.start();
    try {
      const candidate = version !== 'legacy';
      result = () => candidate ? call('planBooking', watch) : call('prepareWatchTask', plan);
      if (previousId) {
        const stale = await send([...history, change], previousId);
        assert.ok(stale.action === 'ask');
        assert.match(stale.text, /已失效/);
        if (candidate) assert.deepEqual(requests, ['legacy'], '切到候选时不能用旧摘要发起模型调用');
      }
      const session = id + i;
      previousId = session;
      assert.equal((await send([start], session)).action, 'watch');
      if (candidate) {
        assert.deepEqual(await route('POST /api/agent/max-price', { session, maxPrice: 380 }), { maxPrice: 380 });
        const before = requests.length;
        result = () => call('planBooking', { operation: 'modify', cardPay: true });
        await assert.rejects(send([...history, user('改到周日')], session), /未能识别/);
        assert.deepEqual(requests.slice(before), ['plan'], '拒绝越权，不把同一句话再交给旧版');
        const entered = Promise.withResolvers<void>();
        const late = Promise.withResolvers<Response>();
        result = () => { entered.resolve(); return late.promise; };
        const running = send([...history, user('改到周日')], session);
        await entered.promise;
        const queued = send([...history, change], session);
        const stopped = Promise.all([running, queued].map(promise => assert.rejects(promise, { name: 'AbortError' })));
        assert.deepEqual(await route('POST /api/agent/stop', { session }), { stopped: true });
        await stopped;
        late.resolve(call('planBooking', { operation: 'modify', date: '2027-01-03' }));
        const next = await send([...history, change], session);
        assert.ok(next.action === 'watch');
        assert.deepEqual([next.params.date, next.params.maxPrice, next.params.intervalMs], [plan.date, 380, 15000]);
        assert.deepEqual(requests.slice(before), ['plan', 'plan']);
        result = () => call('prepareWatchTask', plan);
        assert.equal((await mod.reply([start]) as AgentReply).action, 'watch', '无会话的旧客户端继续使用原协议');
      }
      const [stored, ...duplicates] = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepEqual(duplicates, []);
      assert.deepEqual({ ...stored, logs: [] }, task);
      assert.equal(stored.logs.length, i + 1, '每次恢复只进一次等待，未触发预检和交易');
      assert.equal(replay.mock.callCount(), i + 1);
      assert.equal(fs.readFileSync(orders, 'utf8'), savedOrder);
    } finally {
      runtime.stop();
      runtime.release();
      t.mock.timers.tick(500);
      await new Promise(resolve => setImmediate(resolve));
    }
  }
  assert.deepEqual(requests, ['legacy', 'plan', 'plan', 'plan', 'legacy', 'legacy', 'legacy']);
});
