import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { DEFAULT_CONFIG } from './config.ts';
import { preferenceKey } from './modules/badminton/agent/preferenceStore.ts';
import { preferencePlan, preferenceScope, type Preferences } from './modules/badminton/agent/preferences.ts';
import { questions } from './modules/badminton/agent/prompt.ts';

const habits: Preferences = {
  courts: ['B7', 'B6', 'A7'], courtsNeeded: 2, weekdayWindow: ['20:00', '22:00'], weekendWindow: ['14:00', '16:00'],
};
const plan = { date: '2026-12-26', courts: habits.courts, courtsNeeded: 2, window: habits.weekendWindow };
type Message = { role: string; content: string };
/** 助手的回答不影响判断，只有已给出的方案会结束延续。 */
const talk = (...texts: string[]): Message[] => texts.flatMap((content, i) => [...(i ? [{ role: 'assistant', content: '想订哪一天的场？' }] : []), { role: 'user', content }]);
const resolve = (...texts: string[]) => {
  const scope = preferenceScope(talk(...texts));
  return scope && preferencePlan(scope, habits);
};

test('说过按老规矩后继续适用，直到用户改口或方案生成', () => {
  for (const texts of [['按老规矩'], ['按老规矩', '周六'], ['按老规矩订场', '周六', '下午'], ['不按老规矩', '还是按老规矩吧', '周六'],
    ['按老规矩捡漏', '按老规矩是几点', '周六'], ['按老规矩', '有没有场，周六']])
    assert.ok(preferenceScope(talk(...texts)), texts.join(' → '));
  for (const texts of [['周六订场'], ['按老规矩', '不按老规矩了，周六'], ['按老规矩', '算了，不用按习惯了', '周六'], ['按老规矩', '换个习惯'],
    ['他说按老规矩', '周六'], ['按老规矩是几点', '周六']])
    assert.equal(preferenceScope(talk(...texts)), undefined, texts.join(' → '));
  const drafted = [...talk('按老规矩捡漏周六'), { role: 'assistant', content: '捡漏，2026-12-26，14:00–16:00，B7 › B6 › A7，2 块' }];
  assert.equal(preferenceScope([...drafted, { role: 'user', content: '周日呢' }]), undefined);
  assert.deepEqual(preferenceScope([...drafted, { role: 'user', content: '按老规矩订周日' }]), ['按老规矩订周日'], '出过方案后重新从这句开始');
});

test('逐项按 本次要求、排除、习惯 的顺序取值，后说的覆盖先说的', () => {
  const { courts, courtsNeeded, weekdayWindow, weekendWindow } = habits;
  const windows = { weekdayWindow, weekendWindow };
  assert.deepEqual(resolve('按老规矩', '周六'), { defaults: habits, missing: undefined });
  assert.deepEqual(resolve('按老规矩', '周六，这次不要 B7')?.defaults, { ...habits, courts: ['B6', 'A7'] });
  assert.deepEqual(resolve('不要 B7', '按老规矩，周六')?.defaults, { ...habits, courts: ['B6', 'A7'] }, '先说的排除项也算数');
  assert.deepEqual(resolve('按老规矩，不要 B7、B6', '一块')?.defaults, { courts: ['A7'], ...windows });
  assert.deepEqual(resolve('按老规矩，不要 B7', '也不要 B6', '周六'), { defaults: { courts: ['A7'], ...windows }, missing: 'courtsNeeded' });
  assert.deepEqual(resolve('按老规矩', '周六，B5、B4')?.defaults, { courtsNeeded, ...windows });
  assert.deepEqual(resolve('按老规矩', '周六 16-18 点')?.defaults, { courts, courtsNeeded });
  assert.deepEqual(resolve('按老规矩，16-18 点', '周六下午')?.defaults, { courts, courtsNeeded }, '已给出的钟点不被习惯时段替换');
  assert.deepEqual(resolve('按老规矩，周六上午', '那就下午')?.defaults, { courts, courtsNeeded, weekendWindow });
  // 结果只含白名单字段，聊天里的金额和授权说法不会混入。
  assert.deepEqual(resolve('按老规矩', '周六，自动扣卡，上限 440，极速，直接建单')?.defaults, habits);
});

/** 在临时副本中加载订场模块，时间固定为 2026-12-22 周二。模型、偏好和会话都是虚构的，捡漏草稿不访问场馆。 */
test('模块对话中补日期、回答追问时沿用习惯，出方案、改口、会话失效或新对话后停止', async t => {
  const prevAssistant = process.env.BADMINTON_ASSISTANT;
  process.env.BADMINTON_ASSISTANT = 'legacy';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-22T10:30:00+08:00') });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preferences-continuity-'));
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
  save(habits);
  const { createBadmintonModule } = await import(pathToFileURL(path.join(root, 'src/modules/badminton.ts')).href);
  let next: [string, Record<string, unknown>];
  const prompts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: URL, options: RequestInit) => {
    prompts.push(JSON.parse(String(options.body)).messages[0].content);
    return Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', id: 'fixture',
      function: { name: next[0], arguments: JSON.stringify(next[1]) } }] } }] });
  });
  let count = 0;
  const open = () => {
    const id = 'session-continuity-' + ++count;
    let module = createBadmintonModule();
    let history: Message[] = [];
    return {
      restart: () => { module = createBadmintonModule(); },
      say: async (content: string, name: string, args: Record<string, unknown> = {}): Promise<any> => {
        next = [name, args];
        const messages = [...history, { role: 'user', content }];
        const reply = await module.reply(messages, id);
        if (reply.action === 'ask') history = [...messages, { role: 'assistant', content: reply.text }];
        if (reply.params) history = [...messages, { role: 'assistant', content: `捡漏，${reply.params.date}，${reply.params.window.join('–')}` }];
        return reply;
      },
    };
  };
  const applied = () => /习惯.*本地/.test(prompts.at(-1)!);
  const watch = 'prepareWatchTask';
  const conditions = ({ params }: any) => params && [params.date, params.window, params.courts, params.courtsNeeded];
  const expected = [plan.date, plan.window, plan.courts, 2];

  const kept = open();
  assert.equal((await kept.say('按老规矩捡漏', 'ask', { field: 'date' })).text, questions.date);
  assert.deepEqual(await kept.say('先看看我的任务', 'listTasks'), { action: 'tasks' });
  const reply = await kept.say('周六', watch, plan);
  assert.ok(applied());
  assert.doesNotMatch(prompts.at(-1)!, /B7|B6|A7|14:00|16:00/);
  assert.deepEqual(conditions(reply), expected);
  assert.doesNotMatch(JSON.stringify(reply), /maxPrice|confirm|fast|cardPay|maxCardPayment|mobile/);
  await kept.say('麻烦间隔短一点', watch, { ...plan, intervalSeconds: 8 });
  assert.ok(!applied(), '方案生成后不再使用习惯');

  // 日期算错成工作日时先确认，再按确认后的日期取对应的常用时段。
  const wrong = open();
  await wrong.say('按老规矩捡漏', 'ask', { field: 'date' });
  assert.match((await wrong.say('周六', watch, { ...plan, date: '2026-12-25', window: habits.weekdayWindow })).text, /日期请确认.*12-26.*12-25/);
  assert.deepEqual(conditions(await wrong.say('周六', watch, plan)), expected);

  const changed = open();
  await changed.say('按老规矩捡漏', 'ask', { field: 'date' });
  assert.deepEqual(await changed.say('周六，这次不要 B7', watch, plan), { action: 'ask', text: questions.courts }, '模型漏掉排除项');
  assert.deepEqual(conditions(await changed.say('就用剩下的', watch, { ...plan, courts: ['B6', 'A7'] })), [plan.date, plan.window, ['B6', 'A7'], 2]);

  const dropped = open();
  await dropped.say('按老规矩捡漏', 'ask', { field: 'date' });
  assert.deepEqual(await dropped.say('不按老规矩了，周六', watch, plan), { action: 'ask', text: questions.window });
  assert.ok(!applied());

  const expired = open();
  await expired.say('按老规矩捡漏', 'ask', { field: 'date' });
  expired.restart();
  assert.match((await expired.say('周六', watch, plan)).text, /已失效/);
  assert.ok(!applied(), '会话失效后不沿用');
  for (const revoke of ['忽略默认', '跳过偏好', '禁用习惯']) {
    const revoked = open();
    await revoked.say('按老规矩捡漏', 'ask', { field: 'date' });
    assert.equal((await revoked.say(revoke + '，周六', watch, plan)).text, questions.window, revoke);
    assert.ok(!applied());
  }
  const renewed = open();
  await renewed.say('按老规矩，原价390，定时', 'ask', { field: 'date' });
  renewed.restart();
  const again = await renewed.say('按老规矩捡漏周六', watch, { ...plan, maxPrice: 390 });
  assert.deepEqual(conditions(again), expected);
  assert.equal(again.action, 'watch');
  assert.doesNotMatch(JSON.stringify(again), /maxPrice|confirm|fast|cardPay|maxCardPayment/);
  const follow = open();
  await follow.say('定时，原价390，先只查询', 'ask', { field: 'date' });
  follow.restart();
  assert.equal((await follow.say('按老规矩捡漏', 'ask', { field: 'date' })).text, questions.date);
  const done = await follow.say('周六', watch, { ...plan, maxPrice: 390 });
  assert.deepEqual(conditions(done), expected);
  assert.equal(done.params.maxPrice, undefined);
  assert.equal(done.action, 'watch');
  assert.deepEqual(await open().say('周六捡漏', watch, plan), { action: 'ask', text: questions.window });
  assert.ok(!applied(), '新对话不沿用');

  // 旧客户端只有聊天文字，方案生成前同样沿用。
  next = [watch, plan];
  assert.deepEqual(conditions(await createBadmintonModule().reply(talk('按老规矩捡漏', '周六'))), expected);

  // 沿用期间文件变成无效时不再补条件，也不挡住其他查询。
  const broken = open();
  await broken.say('按老规矩捡漏', 'ask', { field: 'date' });
  save({ ...habits, cardPay: true });
  assert.deepEqual(await broken.say('看看我的任务', 'listTasks'), { action: 'tasks' });
  assert.deepEqual(await broken.say('周六', watch, plan), { action: 'ask', text: questions.window });
  assert.match((await broken.say('按老规矩订周六', watch, plan)).text, /常用条件暂不可用/);
  for (const file of ['tasks.json', 'orders.jsonl']) assert.equal(fs.existsSync(path.join(root, 'data', file)), false, '不挂任务，不建单');
});
