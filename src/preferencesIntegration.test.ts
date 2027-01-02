import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { DEFAULT_CONFIG } from './config.ts';
import { preferenceKey } from './modules/badminton/agent/preferenceStore.ts';
import type { AgentReply } from './modules/badminton/agent/types.ts';
import { questions } from './modules/badminton/agent/prompt.ts';

const habits = {
  courts: ['B7', 'B6', 'A7'], courtsNeeded: 2, weekdayWindow: ['20:00', '22:00'], weekendWindow: ['14:00', '16:00'],
};
const plan = { date: '2099-12-19', courts: habits.courts, courtsNeeded: 2, window: habits.weekendWindow };
const trigger = '按老规矩周六捡漏';

/** 只在临时副本加载订场模块。用捡漏草稿验证条件，只使用合成订场账号。 */
async function fixture(t: TestContext) {
  const prevAssistant = process.env.BADMINTON_ASSISTANT;
  process.env.BADMINTON_ASSISTANT = 'legacy';
  // 周二。“周六”“周一”按这一天推算，不随运行日期变化。
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2099-12-15T10:00:00+08:00') });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-preferences-'));
  t.after(() => {
    if (prevAssistant === undefined) delete process.env.BADMINTON_ASSISTANT;
    else process.env.BADMINTON_ASSISTANT = prevAssistant;
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.cpSync(import.meta.dirname, path.join(root, 'src'), { recursive: true, filter: f => !f.endsWith('.test.ts') });
  const write = (file: string, value: unknown) => fs.writeFileSync(path.join(root, file), JSON.stringify(value));
  write('package.json', { type: 'module' });
  write('agent.local.json', { baseUrl: 'https://offline.invalid', apiKey: 'fixture', model: 'test' });
  fs.mkdirSync(path.join(root, 'data'));
  const accountKey = 'synthetic-account';
  write('data/credentials.json', { accountKey, xCentreToken: 'fake', c: 'fake' });
  const save = (value: unknown) => write('data/preferences.local.json', {
    format: 1, imported: false, profiles: { [preferenceKey(accountKey, DEFAULT_CONFIG)]: value },
  });
  const { createBadmintonModule } = await import(pathToFileURL(path.join(root, 'src/modules/badminton.ts')).href);
  const module = createBadmintonModule();
  const requests: { role: string; content: string }[][] = [];
  let args = plan;
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    assert.equal(url.href, 'https://offline.invalid/chat/completions');
    requests.push(JSON.parse(String(options.body)).messages);
    const call = { name: 'prepareWatchTask', arguments: JSON.stringify(args) };
    return Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', id: 'fixture', function: call }] } }] });
  });
  const ask = async (content: string, patch = {}, id?: string): Promise<AgentReply> => {
    args = { ...plan, ...patch };
    return module.reply([{ role: 'user', content }], id);
  };
  return { ask, save, requests };
}

test('仅明确要求时读取本机偏好，缺文件仍走正常对话，配置错误不泄漏给模型或页面', async t => {
  const { ask, save, requests } = await fixture(t);
  const slots = '，周六 14-16 点，B7 B6 A7 要两块，捡漏';
  assert.equal((await ask(trigger + slots)).action, 'watch');
  save({ ...habits, instructions: 'private-fixture' });
  for (const text of ['本周六捡漏', '这次不按老规矩', '他说按老规矩']) assert.equal((await ask(text + slots)).action, 'watch');
  const bad = await ask(trigger);
  assert.equal(bad.action, 'ask');
  assert.doesNotMatch(JSON.stringify(bad), /private-fixture|preferences/);
  assert.equal(requests.length, 4);
  assert.doesNotMatch(JSON.stringify(requests), /private-fixture|B7、B6、A7/);
});

test('仅本地补全习惯，按星期校验窗口，明确说的场地、时间和块数优先', async t => {
  const { ask, save, requests } = await fixture(t);
  save(habits);
  const first = await ask(trigger, { courts: undefined, window: undefined, courtsNeeded: undefined });
  assert.ok('params' in first);
  assert.deepEqual(first.params.courts, plan.courts);
  assert.deepEqual(first.params.window, plan.window);
  assert.equal(first.params.courtsNeeded, plan.courtsNeeded);
  assert.deepEqual(requests[0].slice(1), [{ role: 'user', content: trigger }]);
  assert.doesNotMatch(JSON.stringify(requests[0]), /B7|B6|A7|同时需要 2 块|14:00|16:00|20:00|22:00/);
  assert.doesNotMatch(JSON.stringify(first.params), /maxPrice|confirm|fast|cardPay|mobile/);
  assert.equal((await ask('按老规矩周一捡漏', { date: '2099-12-21', window: habits.weekdayWindow })).action, 'watch');
  assert.equal((await ask('按老规矩周六捡漏 16-18，B4 一块', {
    courts: ['B4'], courtsNeeded: 1, window: ['16:00', '18:00'],
  })).action, 'watch');
  assert.doesNotMatch(requests.at(-1)![0].content, /B7、B6、A7|同时需要 2 块|14:00–16:00/);
});

test('排除后不够时先追问，模型放宽场地、改变顺序、降低块数或填错时段均无方案', async t => {
  const { ask, save, requests } = await fixture(t);
  save(habits);
  assert.deepEqual(await ask('按老规矩，不要 B7、B6'), { action: 'ask', text: questions.courtsNeeded });
  assert.deepEqual(await ask('按老规矩，只要 V 区'), { action: 'ask', text: questions.courts });
  assert.equal(requests.length, 0);
  const exclude = '不要 B7，其他按老规矩周六捡漏';
  assert.equal((await ask(exclude, { courts: ['B6', 'A7'] })).action, 'watch');
  assert.doesNotMatch(JSON.stringify(requests[0]), /B6|A7|14:00|16:00/);
  assert.deepEqual(await ask(exclude), { action: 'ask', text: questions.courts });
  assert.deepEqual(await ask(trigger, { courts: ['A7', 'B6', 'B7'] }), { action: 'ask', text: questions.courts });
  assert.deepEqual(await ask(trigger, { courtsNeeded: 1 }), { action: 'ask', text: questions.courtsNeeded });
  assert.deepEqual(await ask(trigger, { window: habits.weekdayWindow }), { action: 'ask', text: questions.window });
  await assert.rejects(ask(trigger, { courts: undefined, confirm: true }), /未能识别/);
});

test('同一会话有草稿后不再加载偏好，新会话重新读取', async t => {
  const { ask, save, requests } = await fixture(t);
  const id = 'session-preference-one';
  save(habits);
  assert.equal((await ask(trigger, {}, id)).action, 'watch');
  save({ ...habits, fast: true });
  const kept = await ask(trigger, { courtsNeeded: 1 }, id);
  assert.ok('params' in kept);
  assert.equal(kept.params.courtsNeeded, 2);
  assert.doesNotMatch(requests.at(-1)![0].content, /B7、B6、A7/);
  assert.equal((await ask(trigger, {}, 'session-preference-two')).action, 'ask');
});
