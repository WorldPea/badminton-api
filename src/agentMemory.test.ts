import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { WebSession } from './modules.ts';
import type { AgentReply } from './modules/badminton/agent/types.ts';

const session = 'scope-session-0001';
const web = { id: 'private-web-a', active: () => true };
const slots = { date: '2099-12-19', window: ['14:00','16:00'], courts: ['B7','B6'], courtsNeeded: 2, maxPrice: 390 };
const plan = { operation: 'new', mode: 'watch', watchText: '捡漏', ...slots };

async function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(import.meta.dirname, path.join(dir, 'src'), { recursive: true, filter: f => !f.endsWith('.test.ts') });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(dir, 'agent.local.json'), '{"baseUrl":"https://offline.invalid","model":"mock","apiKey":"private-mock"}');
  const load = (file: string) => import(pathToFileURL(path.join(dir, 'src', file)).href);
  const config: typeof import('./config.ts') = await load('config.ts');
  const account = (key?: string) => config.saveCredentials({ xCentreToken: 'private-token', accountKey: key, c: 'private-c', altySsoToken: 'private-sso' });
  account('private-account-a');
  const { createBadmintonModule }: typeof import('./modules/badminton/index.ts') = await load('modules/badminton/index.ts');
  const mod = createBadmintonModule();
  const requests: string[] = [];
  const route = (key: string, body: object, who = web as WebSession) =>
    mod.routes!['POST /api/' + key]({ ...body }, new URL('http://localhost/'), who) as Promise<any>;
  const send = (content: string, who = web as WebSession) => mod.reply([{ role: 'user', content }], session,
    { webSession: who, signal: new AbortController().signal }) as Promise<AgentReply>;
  const start = async () => {
    const reply = await send('2099-12-19 14到16点，按B7、B6要两块，原价上限390元，捡漏');
    assert.ok(reply.action === 'watch' && reply.revision);
    return { session, revision: reply.revision };
  };
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(url.hostname, 'offline.invalid');
    requests.push(String(init.body));
    const tool = { id: 'one', type: 'function', function: { name: 'planBooking', arguments: JSON.stringify(plan) } };
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [tool] } }] });
  });
  const restore = (who?: WebSession) => route('agent/session', { action: 'restore', session }, who);
  return { start, route, send, account, config, requests, restore, load, mod };
}

test('会话恢复按网页登录、订场账号、场馆和运动项目隔离，只恢复需求，不恢复旧卡', async t => {
  const { start, restore, route, config, account, requests } = await setup(t);
  const a = await start();
  const other = { ...web, id: 'private-web-b' };
  assert.deepEqual(await restore(other), { expired: true });
  await assert.rejects(route('agent/max-price', { ...a, maxPrice: 480 }, other), /失效/);
  assert.deepEqual(await route('agent/session', { action: 'check', ...a }), { valid: true });
  const result = await restore();
  assert.match(result.summary, /B7.*B6.*390/);
  assert.doesNotMatch(JSON.stringify(result), /private-|inventory|revision|params|orderId|cardPay|confirm|fast/);
  await assert.rejects(route('agent/session', { action: 'check', ...a }), /失效/);
  for (const key of ['propertyValueId','stadiumId'] as const) {
    const current = config.loadConfig();
    config.saveConfig({ ...current, [key]: current[key] + 1 });
    assert.deepEqual(await restore(), { expired: true });
    config.saveConfig(current);
    assert.deepEqual(await restore(), { expired: true });
    await start();
  }
  account('private-account-b');
  assert.deepEqual(await restore(), { expired: true });
  account('private-account-a');
  assert.deepEqual(await restore(), { expired: true });
  account();
  await start();
  assert.deepEqual(await restore(), { expired: true });
  assert.equal(requests.length, 4);
  assert.doesNotMatch(requests.join(''), /private-|scope-session/);
});

test('改价、清空和旧卡提交均受服务端限制，订单、任务接口不接受失效方案或擅自改场', async t => {
  const { start, route, account, restore, requests } = await setup(t);
  const a = await start();
  await route('agent/max-price', { ...a, maxPrice: null });
  assert.doesNotMatch((await restore()).summary, /390/);
  await route('agent/session', { action: 'clear', session });
  const card = await start();
  const submit = { ...slots, agentDraft: card, mode: 'watch', until: '2099-12-18T15:00',
    intervalMs: 10000, confirm: true, mobile: '13800000000' };
  await assert.rejects(route('task', { ...submit, courts: ['B7', 'A8'] }), /方案/);
  await assert.rejects(route('task', submit), /失效/);
  const next = await start();
  await route('agent/session', { action: 'clear', session });
  assert.deepEqual(await restore(), { expired: true });
  await assert.rejects(route('task', { ...submit, agentDraft: next }), /失效/);
  const stale = await start();
  account('private-account-b');
  await assert.rejects(route('book', { ...slots, agentDraft: stale, confirm: true, mobile: '13800000000' }), /失效/);
  assert.equal(requests.length, 4);
});

test('有效捡漏卡只消费一次，不能沿用调价前的高上限或在任务中携带会话和扣卡授权', async t => {
  const { start, route, mod, load, restore } = await setup(t);
  const { Scheduler } = await load('scheduler.ts');
  const accepted: any[] = [];
  t.mock.method(Scheduler.prototype, 'create', (input: any) => {
    accepted.push(input);
    return { ...input, logs: [] };
  });
  t.mock.method(console, 'log', t.diagnostic.bind(t));
  const runtime = mod.prepare!();
  runtime.start();
  t.after(() => { runtime.stop(); runtime.release(); });
  const submit = (agentDraft: object, maxPrice: number) => route('task', {
    ...slots, mode: 'watch', until: '2099-12-18T15:00', intervalMs: 10000, maxPrice,
    confirm: false, cardPay: false, agentDraft, mobile: '13800000000',
  });
  const first = await start();
  await route('agent/max-price', { ...first, maxPrice: 350 });
  await assert.rejects(submit(first, 390), /方案/);
  assert.equal(accepted.length, 0);
  const second = await start();
  await route('agent/max-price', { ...second, maxPrice: 350 });
  await submit(second, 350);
  await assert.rejects(submit(second, 350), /失效/);
  assert.deepEqual(await restore(), { expired: true });
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].maxPrice, 35000);
  assert.deepEqual(accepted[0].plan.courts, slots.courts);
  assert.equal(accepted[0].confirm, false);
  assert.equal(accepted[0].cardPay, false);
  assert.doesNotMatch(JSON.stringify(accepted[0]), /agentDraft|session|revision|private-/);
});
