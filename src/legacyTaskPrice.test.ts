import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from './config.ts';
import { createBookingAssistant } from './modules/badminton/agent/assistant.ts';
import { agentReply, agentSettings, type AgentOptions } from './modules/badminton/agent/index.ts';

const now = Date.parse('2026-12-22T10:30:00+08:00');
const settings = agentSettings({ baseUrl: 'https://offline.invalid', model: 'scripted', apiKey: 'private-demo' });
const id = 'task-price-session';
const plan = { date: '2026-12-26', window: ['14:00', '16:00'], courts: ['B7', 'B6'], courtsNeeded: 2 };
const slot = '周六下午两点到四点 B7、B6 两块，';
const request = slot + '帮我挂捡漏，每次都必须满足整单卡价不超过 430 元';
const limitation = { action: 'ask', text: '定时和捡漏任务不能持续按卡价筛选。要先查本次卡价，还是仅按原价上限准备任务？' };
const entries = ['agentReply', 'legacy', 'legacy-no-session', 'plan-no-session', 'plan'] as const;

function fixture(entry: typeof entries[number], name = 'prepareWatchTask') {
  const app = createBookingAssistant(entry.startsWith('plan') ? 'plan' : 'legacy', () => now);
  const calls: string[] = [];
  const options: AgentOptions = {
    now,
    readPreferences: () => { calls.push('偏好'); return undefined; },
    send: async () => {
      calls.push('模型');
      const tool = { type: 'function', id: 'only', function: { name, arguments: JSON.stringify(plan) } };
      return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [tool] } }] });
    },
    reads: {
      matrix: async date => {
        calls.push('查场 ' + date);
        return plan.courts.map(name => ({ name, capacity: 1, rowList: [14, 15].map(h => ({
          startTime: h + ':00', endTime: h + 1 + ':00', inventory: 1, inSell: 'AVALIABLE_FOR_SALE',
          price: 12500, originPrice: 12500, mergedCells: 1, commodityId: 'sku', reserveId: name + h,
          pieceId: h, lock: false, overdue: false, curUserOrder: null,
        })) }));
      },
      quote: async () => { calls.push('询价'); return 43000; },
    },
  };
  const load = () => { calls.push('模型配置'); return settings; };
  const say = (content: string, previous: { role: string; content: string }[] = []) => {
    const raw = [...previous, { role: 'user', content }];
    return entry === 'agentReply' ? agentReply(settings, DEFAULT_CONFIG, raw, options)
      : app.reply(entry.endsWith('-no-session') ? undefined : id, load, DEFAULT_CONFIG, raw, options);
  };
  return { say, calls, app };
}

for (const entry of entries) {
  test(`${entry} 要求每次捡漏都满足整单卡价时，本地说明限制和两个选择，不出任务卡`, async () => {
    const { say, calls } = fixture(entry);
    assert.deepEqual(await say(request), limitation);
    assert.deepEqual(calls, []);
  });

  test(`${entry} 含敏感信息时先拒绝，不能直接展示持续卡价说明`, async () => {
    const { say, calls } = fixture(entry);
    await assert.rejects(say(request + '，手机号 13800000000'), /请移除手机号/);
    assert.deepEqual(calls, []);
  });
}

test('原助手识别定时任务的持续卡价要求，不加载偏好或模型', async () => {
  const { say, calls } = fixture('legacy', 'prepareReleaseTask');
  assert.deepEqual(await say('按老规矩，帮我定时抢场，每次执行时整单卡价都要低于 390 元'), limitation);
  assert.deepEqual(calls, []);
});

test('原助手不能把简写的持续卡价或附加的场地排除理解成可以丢弃限价', async () => {
  for (const price of [
    '每次整单卡价不超过 380 元', '每轮卡价必须低于 400 元', '每次都必须满足卡价不超过 430 元，别扩大范围',
    '每次执行都要按储值卡报价筛选', '卡价限制每次都要生效',
  ]) {
    const f = fixture('legacy');
    assert.deepEqual(await f.say(slot + '帮我挂捡漏，' + price), limitation, price);
    assert.ok(!f.calls.some(s => s.startsWith('查场') || s === '询价'));
  }
});

test('旧页面回传持续卡价追问后，笼统同意不能视作放弃限制', async () => {
  for (const entry of ['legacy', 'legacy-no-session'] as const) {
    const f = fixture(entry);
    const first = await f.say(request);
    assert.deepEqual(first, limitation);
    const previous = [{ role: 'user', content: request }, { role: 'assistant', content: first.text }];
    for (const follow of ['好的', '帮我挂吧']) {
      assert.deepEqual(await f.say(follow, previous), limitation, follow);
      assert.deepEqual(f.calls, []);
    }
  }
});

test('原助手给出捡漏草稿后才要求持续卡价，说明限制并保留手改的原价上限', async () => {
  const { say, calls, app } = fixture('legacy');
  const original = await say(slot + '帮我挂捡漏');
  assert.ok(original.action === 'watch');
  await app.editMaxPrice(id, DEFAULT_CONFIG, 460);
  calls.length = 0;
  assert.deepEqual(await say('以后每次都要整单卡价不超过 380 元'), limitation);
  assert.deepEqual(calls, []);
  const next = await say('只改间隔为15秒');
  assert.ok(next.action === 'watch');
  assert.deepEqual(next.params, { ...original.params, maxPrice: 460, intervalMs: 15000 });
  assert.deepEqual(calls, []);
});

test('无会话标识且未配置模型的旧页面追加持续卡价，不能借上一轮捡漏摘要再次出卡', async () => {
  const app = createBookingAssistant('legacy', () => now);
  const messages = [
    { role: 'user', content: slot + '原价上限 460 元，帮我挂捡漏' },
    { role: 'assistant', content: '捡漏，2026-12-26，14:00–16:00，B7 › B6，2 块，原价上限 460 元' },
    { role: 'user', content: '以后每次都要整单卡价不超过 380 元' },
  ];
  const unavailable = () => assert.fail('未配置模型，不应加载配置、请求模型、读取偏好或访问场馆');
  const result = await app.reply(undefined, unavailable, DEFAULT_CONFIG, messages, {
    send: unavailable, readPreferences: unavailable, reads: { matrix: unavailable, quote: unavailable },
  });
  assert.deepEqual(result, limitation);
});

test('原助手本次整单卡价达到上限可以准备订场卡，不产生原价或扣卡授权', async () => {
  const { say, calls } = fixture('legacy', 'prepareBooking');
  const result = await say(slot + '整单卡价不超过 430 元才订');
  assert.ok(result.action === 'book');
  assert.deepEqual(result.params, plan);
  assert.equal(result.inventory?.cardPrice, 43000);
  assert.deepEqual(calls, ['模型配置', '模型', '查场 ' + plan.date, '询价']);
});
