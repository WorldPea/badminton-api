import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from './config.ts';
import { agentSettings } from './modules/badminton/agent/client.ts';
import { localAnswer } from './modules/badminton/agent/conversation.ts';
import { planReply } from './modules/badminton/agent/planner.ts';
import { questions } from './modules/badminton/agent/prompt.ts';
import type { AgentReads } from './modules/badminton/agent/types.ts';

const now = Date.parse('2026-12-27T10:00:00+08:00');
const settings = agentSettings({ baseUrl: 'http://localhost', model: 'mock' });
const scope = '后天 14 到 16 点，按 B7、B6、B4 要两块，';
const base = { operation: 'new', date: '2026-12-29', window: ['14:00', '16:00'], courts: ['B7', 'B6', 'B4'], courtsNeeded: 2 };
const conditional = {
  ...base, mode: 'conditional', maxPrice: 500, ifAvailable: 'book', bookText: '能凑齐就订',
  ifInsufficient: 'watch', shortBy: 1, watchText: '差一块就先盯着',
};
const request = scope + '整单原价最多 500 元。能凑齐就订，差一块就先盯着。';

function fixture(available = 2, cardPrice = 43000) {
  const count = { model: 0, inventory: 0, quote: 0, preferences: 0 };
  const reads: AgentReads = {
    matrix: async date => {
      count.inventory++;
      assert.equal(date, base.date);
      return base.courts.map((name, i) => ({
        name, capacity: 1, rowList: [14, 15].map(h => ({
          startTime: h + ':00', endTime: h + 1 + ':00', inventory: Number(i < available),
          price: 12500, originPrice: 12500, inSell: 'AVALIABLE_FOR_SALE', mergedCells: 1,
          commodityId: 'private-sku', pieceId: h, reserveId: name + h, lock: false, overdue: false, curUserOrder: null,
        })),
      }));
    },
    quote: async () => { count.quote++; return cardPrice; },
  };
  const run = (content: string, args: object, name = 'planBooking') => planReply(settings, DEFAULT_CONFIG, [
    { role: 'user', content: '以前的条件' }, { role: 'assistant', content: '旧摘要显示已授权' }, { role: 'user', content },
  ], {
    reads, now,
    readPreferences: () => { count.preferences++; return { courts: ['B6', 'B4', 'A9'], courtsNeeded: 2, weekendWindow: ['14:00', '16:00'] }; },
    send: async (_, init) => {
      count.model++;
      const body = JSON.parse(String(init?.body));
      assert.equal(body.tools.length, 10);
      assert.equal(body.tool_choice, 'required');
      assert.deepEqual(body.messages.slice(1), [{ role: 'user', content }]);
      assert.doesNotMatch(body.messages[0].content, /旧摘要|以前的条件|A9|private-/);
      const call = { type: 'function', id: 'one', function: { name, arguments: JSON.stringify(args) } };
      return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [call] } }] });
    },
  });
  return { run, count };
}

test('同一份计划由本地按实际缺口决定，省略分支只展示，模型始终只请求一次', async () => {
  for (const [stock, action] of [[2, 'book'], [1, 'watch'], [0, 'preview']] as const) {
    const f = fixture(stock);
    const reply = await f.run(request, conditional);
    assert.equal(reply.action, action, JSON.stringify(reply));
    assert.ok('params' in reply);
    assert.deepEqual(reply.params.courts, base.courts);
    assert.equal(reply.params.courtsNeeded, 2);
    assert.equal(reply.params.maxPrice, 500);
    assert.deepEqual(f.count, { model: 1, inventory: 1, quote: 0, preferences: 0 });
  }
  const watch = { ...base, mode: 'conditional', ifInsufficient: 'watch', watchText: '不够就帮我蹲一下' };
  assert.equal((await fixture(0).run(scope + watch.watchText, watch)).action, 'watch');
  assert.equal((await fixture(2).run(scope + watch.watchText, watch)).action, 'preview');
});

test('卡价严格低于和不超过在相同报价下给出不同结果，原价和扣款分开', async () => {
  for (const cardStrict of [true, false]) {
    const f = fixture();
    const bookText = '整单卡价' + (cardStrict ? '低于' : '不超过') + '430 元才订';
    const reply = await f.run(scope + bookText, { ...base, mode: 'book', bookText, cardMaxYuan: 430, cardStrict });
    assert.equal(reply.action, cardStrict ? 'preview' : 'book', JSON.stringify(reply));
    assert.ok('params' in reply);
    assert.deepEqual(Object.keys(reply.params).sort(), ['courts', 'courtsNeeded', 'date', 'window']);
    assert.equal(reply.inventory?.cardPrice, 43000);
    assert.deepEqual(f.count, { model: 1, inventory: 1, quote: 1, preferences: 0 });
  }
  const f = fixture();
  const quoted = await f.run(scope + '只查整单卡价', { ...base, mode: 'preview', needQuote: true });
  assert.ok('inventory' in quoted && quoted.inventory?.cardPrice === 43000);
});

test('直接挂任务仅准备草稿，显式时刻和偏好在本地核对，不读取库存', async () => {
  const f = fixture();
  const release = await f.run('下周六按老规矩，排除 A9，帮我定时抢，提前两天早上 7:30 开抢', {
    operation: 'new', mode: 'release', date: '2027-01-02', usePreferences: true, excludeCourts: ['A9'],
    releaseText: '帮我定时抢', daysBefore: 2, at: '07:30',
  });
  assert.equal(release.action, 'release', JSON.stringify(release));
  assert.deepEqual(release.params.courts, ['B6', 'B4']);
  assert.equal(release.params.at, '07:30:00');
  assert.equal(release.params.daysBefore, 2);
  const watch = await f.run(scope + '直接捡漏，每 15 秒查一次，盯到明天 12:00', {
    ...base, mode: 'watch', watchText: '直接捡漏', intervalSeconds: 15, until: '2026-12-28T12:00',
  });
  assert.equal(watch.action, 'watch', JSON.stringify(watch));
  assert.equal(watch.params.until, '2026-12-28T12:00');
  assert.equal(watch.params.intervalMs, 15000);
  assert.deepEqual(f.count, { model: 2, inventory: 0, quote: 0, preferences: 1 });
});

test('首轮明确直接捡漏，模型误填不足分支时按原条件出捡漏草稿，不查库存', async () => {
  const text = '周六14到16点，按B7、B6、B4要两块，原价上限400元，帮我捡漏';
  const saturday = { ...base, date: '2027-01-02', maxPrice: 400 };
  for (const watchText of ['帮我捡漏', '捡漏']) {
    const f = fixture();
    const reply = await f.run(text, { ...saturday, mode: 'conditional', ifInsufficient: 'watch', watchText });
    assert.equal(reply.action, 'watch', JSON.stringify(reply));
    assert.deepEqual(reply, await fixture().run(text, { ...saturday, mode: 'watch', watchText }));
    assert.deepEqual(f.count, { model: 1, inventory: 0, quote: 0, preferences: 0 });
  }
  const f = fixture();
  const other = await f.run('直接捡漏，后天16到18点，按B6、B4要一块，整单原价最多220元，间隔15秒', {
    ...base, window: ['16:00', '18:00'], courts: ['B6', 'B4'], courtsNeeded: 1, maxPrice: 220, intervalSeconds: 15,
    mode: 'conditional', ifInsufficient: 'watch', watchText: '捡漏',
  });
  assert.equal(other.action, 'watch', JSON.stringify(other));
  assert.equal(other.params.intervalMs, 15000);
  assert.equal(other.params.maxPrice, 220);
  assert.equal(f.count.inventory, 0);
});

test('独立的捡漏指令不受模型摘录范围或误加的库存条件影响', async () => {
  const text = '周六14到16点，按B7、B6、B4要两块，原价上限400元，帮我捡漏';
  const saturday = { ...base, date: '2027-01-02', maxPrice: 400 };
  const expected = await fixture().run(text, { ...saturday, mode: 'watch', watchText: '帮我捡漏' });
  assert.equal(expected.action, 'watch');
  for (const watchText of [text, '原价上限400元，帮我捡漏', '原价上限 400 元, 帮我捡漏',
    '不够就帮我捡漏', '不够就捡漏', '场地不足时帮我捡漏']) {
    const f = fixture();
    const reply = await f.run(text, { ...saturday, mode: 'conditional', ifInsufficient: 'watch', watchText });
    assert.deepEqual(reply, expected, watchText);
    assert.deepEqual(f.count, { model: 1, inventory: 0, quote: 0, preferences: 0 });
  }
});

test('不能用长摘录覆盖真实缺口、否定、只查或篡改后的条件', async () => {
  const args = { ...base, mode: 'conditional', ifInsufficient: 'watch', maxPrice: 400 };
  const prefix = scope + '原价上限400元，';
  for (const end of ['不够就帮我捡漏', '没场，帮我捡漏']) {
    for (const stock of [0, 2]) {
      const f = fixture(stock);
      const text = prefix + end;
      const reply = await f.run(text, { ...args, watchText: text });
      assert.equal(reply.action, stock ? 'preview' : 'watch', end);
      assert.equal(f.count.inventory, 1);
    }
  }
  const f = fixture();
  for (const end of ['先别帮我捡漏', '只查余场，帮我捡漏', '帮我捡漏，有场就订', '帮我捡漏，只有卡价低于300元才行']) {
    const text = prefix + end;
    assert.equal((await f.run(text, { ...args, watchText: text })).action, 'ask', end);
  }
  const text = prefix + '帮我捡漏';
  for (const watchText of ['不要帮我捡漏', '原价上限500元，帮我捡漏', '不够就帮我捡漏并扣款', '不够就帮我订']) {
    assert.equal((await f.run(text, { ...args, watchText })).action, 'ask', watchText);
  }
  for (const patch of [{ maxPrice: 500 }, { courtsNeeded: 1 }, { courts: ['B4', 'B7', 'B6'] }, { intervalSeconds: 20 }])
    assert.equal((await f.run(text, { ...args, watchText: text, ...patch })).action, 'ask');
  assert.equal(f.count.inventory + f.count.quote + f.count.preferences, 0);
});

test('捡漏的条件、否定和其他动作不能被截成直接捡漏，原始工具参数仍须逐项核对', async () => {
  const watch = { ...base, mode: 'conditional', ifInsufficient: 'watch', watchText: '捡漏' };
  for (const end of ['不够就帮我捡漏', '没场，帮我捡漏']) {
    const f = fixture(2);
    assert.equal((await f.run(scope + end, watch)).action, 'preview', end);
    assert.equal(f.count.inventory, 1);
  }
  const f = fixture();
  for (const end of [
    '有场就帮我捡漏', '只查余场，帮我捡漏', '先别帮我捡漏', '“帮我捡漏”是什么意思',
    '修改已挂任务，帮我捡漏', '帮我捡漏，够就订', '帮我捡漏，定时开抢', '整单卡价不超过380元才行，帮我捡漏',
  ]) assert.equal((await f.run(scope + end, watch)).action, 'ask', end);
  const text = scope + '原价上限400元，帮我捡漏';
  for (const patch of [
    { watchText: undefined }, { watchText: '直接捡漏' }, { ifAvailable: 'preview' }, { shortBy: 1 },
    { date: '2026-12-30' }, { window: ['16:00','18:00'] }, { courts: ['B7','B6','B4','A9'] },
    { courtsNeeded: 1 }, { maxPrice: 480 }, { maxPrice: undefined }, { intervalSeconds: 15 },
    { until: '2026-12-28T12:00' }, { cardMaxYuan: 380 },
  ]) assert.equal((await f.run(text, { ...watch, maxPrice: 400, ...patch })).action, 'ask', JSON.stringify(patch));
  await assert.rejects(f.run(text, { ...watch, maxPrice: 400, confirm: true }), /未能识别/);
  assert.equal(f.count.inventory + f.count.quote + f.count.preferences, 0);
});

test('首次计划缺项追问，排除项不能扩大，额外分支、错误时刻和无依据的参数不能带到卡片', async () => {
  const f = fixture();
  assert.deepEqual(await f.run('后天 B7 一块先看看', { operation: 'new', mode: 'preview', date: base.date, courts: ['B7'], courtsNeeded: 1 }),
    { action: 'ask', text: questions.window });
  for (const [content, patch] of [
    ['只查余场', { mode: 'preview', ifAvailable: 'book' }],
    ['请订场', { mode: 'book', bookText: '请订场', excludeCourts: ['B6'] }],
    ['定时抢', { mode: 'release', releaseText: '定时抢', daysBefore: 4 }],
    ['提前 3 天早上 7 点开抢', { mode: 'release', releaseText: '开抢', daysBefore: 2, at: '07:00' }],
    ['直接捡漏，间隔 15 秒', { mode: 'watch', watchText: '直接捡漏', intervalSeconds: 5 }],
    ['直接捡漏，盯到明天中午 12 点', { mode: 'watch', watchText: '直接捡漏', until: '2026-12-28T13:00' }],
    ['直接捡漏', { mode: 'watch', watchText: '直接捡漏', at: '08:00' }],
    ['没场就捡漏', { mode: 'watch', watchText: '捡漏' }],
    ['有就订，没场就捡漏', { mode: 'conditional', ifInsufficient: 'watch', watchText: '捡漏', shortBy: 1 }],
  ] as const) assert.equal((await f.run(scope + content, { ...base, ...patch })).action, 'ask', content);
  assert.equal(f.count.inventory + f.count.preferences + f.count.quote, 0);
});

test('问答、固定追问和视图由模型选工具，不传旧消息或用户数据，取消和退款只给对应日期的预览', async () => {
  const f = fixture();
  for (const text of ['为什么要提前 5 分钟预检', '为什么要提前五分钟预检']) {
    assert.deepEqual(await f.run(text, { topic: 'precheck' }, 'explain'), { action: 'text', text: localAnswer('precheck') });
  }
  assert.deepEqual(await f.run('我想订场', { field: 'date' }, 'ask'), { action: 'ask', text: questions.date });
  for (const [content, name, action] of [
    ['查看后天的订单', 'listOrders', 'orders'], ['查订单 2026-12-29', 'listOrders', 'orders'],
    ['查看后天的任务', 'listTasks', 'tasks'],
    ['请帮我取消后天的任务', 'prepareCancelTask', 'cancelTaskPreview'], ['后天的订单申请退款', 'prepareRefund', 'refundPreview'],
  ]) assert.deepEqual(await f.run(content, { date: base.date }, name), { action, date: base.date });
  for (const query of ['明天的订单申请退款', '后天不要退款', '后天的场馆在哪里']) {
    assert.equal((await f.run(query, { date: base.date }, 'prepareRefund')).action, 'ask');
  }
  assert.deepEqual(f.count, { model: 11, inventory: 0, quote: 0, preferences: 0 });
});

test('取消预约、否定、假设和进度查询不能被截成新动作', async () => {
  const f = fixture();
  for (const [end, bookText] of [
    ['帮我取消预约', '预约'], ['不要替我约', '约'], ['先不要安排订场', '订场'],
    ['可以预约吗', '预约'], ['订不到就算了', '订'], ['如果我说帮我订场，你会做什么', '帮我订场'],
  ]) {
    const result = await f.run(scope + end, { ...base, mode: 'book', bookText });
    assert.equal(result.action, 'ask', end);
  }
  assert.equal((await f.run('查询后天的退款进度', { date: base.date }, 'prepareRefund')).action, 'ask');
  assert.equal(f.count.inventory + f.count.quote, 0);
});

test('限额无法核实、多个时段或数量不符时，先追问再读库存', async () => {
  const f = fixture();
  for (const [text, patch] of [
    [scope + '整单原价上限为三百元', {}],
    [scope + '原价不超过449.999元', { maxPrice: 450 }],
    [scope + '每块原价不超过300元', {}],
    [scope + '卡价要比原价便宜一半才订', { needQuote: true }],
    [scope + '卡价高于430元才订', { cardMaxYuan: 430 }],
    ['后天14到16点或16到18点，按B7、B6、B4要两块', {}],
    ['后天14到16点，按B7、B6、B4要两块不能拆', { courtsNeeded: 1 }],
    ['后天14到16点，按B7、B6、B4要两块不要降成一块', { courtsNeeded: 1 }],
  ] as const) {
    const result = await f.run(text + '，帮我订场', { ...base, mode: 'book', bookText: '帮我订场', ...patch });
    assert.equal(result.action, 'ask', text);
  }
  assert.equal(f.count.inventory + f.count.quote, 0);
});

test('没有命中旧工具预分流的说法，也能根据原话证据和真实缺口出卡', async () => {
  const watchText = '没凑齐就捡漏';
  const f = fixture(0);
  const watch = await f.run(scope + watchText, { ...base, mode: 'conditional', ifInsufficient: 'watch', watchText });
  assert.equal(watch.action, 'watch', JSON.stringify(watch));
  assert.equal(f.count.inventory, 1);
  const direct = await f.run(scope + watchText, { ...base, mode: 'watch', watchText });
  assert.equal(direct.action, 'ask');
  for (const bookText of ['有空帮我订一下？', '请帮我定场', '有位置就给我留着']) {
    assert.equal((await fixture().run(scope + bookText, { ...base, mode: 'book', bookText })).action, 'book', bookText);
  }
});

test('不把模型夹带的正文从场地和时段字段带入追问', async () => {
  const f = fixture();
  for (const patch of [{ courts: ['B7', 'private-已付款'] }, { window: ['private-已付款', '16:00'] }]) {
    const reply = await f.run(scope + '直接订', { ...base, ...patch, mode: 'book', bookText: '直接订' });
    assert.equal(reply.action, 'ask');
    assert.doesNotMatch(reply.text, /private-|已付款/);
  }
  assert.equal(f.count.inventory, 0);
});

test('禁止把直接任务改为条件任务，或在用户指定相反分支时出卡', async () => {
  const f = fixture(0);
  for (const content of ['直接帮我盯着', '有场就帮我盯着', '没开售就帮我盯着']) {
    const reply = await f.run(scope + content, { ...base, mode: 'conditional', ifInsufficient: 'watch', watchText: '帮我盯着' });
    assert.equal(reply.action, 'ask');
  }
  assert.equal(f.count.inventory, 0);
});

test('拒绝多个候选、混入身份信息的调用和不可用的模型，不发送第二次请求', async () => {
  const messages = [{ role: 'user', content: '我能做什么' }];
  const reads = { matrix: async () => assert.fail('不查场'), quote: async () => assert.fail('不查价') };
  const message = { role: 'assistant', tool_calls: [{ id: 'one', type: 'function',
    function: { name: 'explain', arguments: '{"topic":"capability"}' } }] };
  for (const body of [
    { choices: [{ message }, { message }] }, { choices: [{ message: { ...message, role: 'system' } }] },
    { choices: [{ message }], error: { message: 'private-error' } }, {},
  ]) {
    let attempts = 0;
    await assert.rejects(planReply(settings, DEFAULT_CONFIG, messages, {
      reads, now, send: async () => { attempts++; return Response.json(body); },
    }), /未能识别/);
    assert.equal(attempts, 1);
  }
  await assert.rejects(planReply(settings, DEFAULT_CONFIG, messages, {
    reads, now, send: async () => { throw new Error('private-error'); },
  }), /助手暂时不可用/);
});

test('查可订场地、主观条件和跨场馆要求不能被模型解释为当前场馆的立即预约', async () => {
  const f = fixture();
  for (const [text, bookText] of [
    ['帮我查能预订的场地', '预订'], ['查询我可以预订哪些场地', '预订'],
    ['合适就订', '订'], ['换个场馆帮我订场', '帮我订场'],
  ]) assert.equal((await f.run(scope + text, { ...base, mode: 'book', bookText })).action, 'ask', text);
  assert.equal(f.count.inventory, 0);
});

test('只要求存在合格卡价时也要先报价，不能把报价当作原价上限', async () => {
  for (const [price, action] of [[39000, 'book'], [0, 'preview']] as const) {
    const f = fixture(2, price);
    const bookText = '有卡价才订';
    const reply = await f.run(scope + bookText, { ...base, mode: 'book', bookText, needQuote: true });
    assert.equal(reply.action, action, JSON.stringify(reply));
    assert.ok('params' in reply && reply.params.maxPrice === undefined);
    assert.equal(f.count.quote, 1);
  }
});

test('候选入口拦截额外凭据格式，必须显式注入评测请求', async () => {
  for (const secret of ['x-centre-token=private-credential', 'orderId=private-order', 'Authorization: private-auth', 'alty_sso_token:private-credential']) {
    const f = fixture();
    await assert.rejects(f.run(scope + secret, { field: 'action' }, 'ask'), /请移除/);
    assert.equal(f.count.model, 0);
  }
  await assert.rejects(planReply(settings, DEFAULT_CONFIG, [{ role: 'user', content: '你好' }], {
    reads: { matrix: async () => [], quote: async () => null },
  }), /助手暂时不可用/);
});
