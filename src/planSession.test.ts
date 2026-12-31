import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from './config.ts';
import { agentSettings } from './modules/badminton/agent/client.ts';
import { createPlanAssistant } from './modules/badminton/agent/planSession.ts';
import { questions } from './modules/badminton/agent/prompt.ts';
import type { AgentOptions, AgentReply } from './modules/badminton/agent/types.ts';

const now = Date.parse('2026-12-27T09:00:00+08:00');
const id = 'test_session_a_01';
const settings = agentSettings({ baseUrl: 'http://localhost', model: 'scripted' });
const start = '后天 14 到 16 点，按 B7、B6 要两块，原价上限 460 元，帮我订场';
const plan = { operation: 'new', mode: 'book', date: '2026-12-29', window: ['14:00', '16:00'],
  courts: ['B7', 'B6'], courtsNeeded: 2, maxPrice: 460, bookText: '帮我订场' };
const modify = { operation: 'modify' };
const supplement = { operation: 'supplement' };
const answer = '预检会先核对登录态，失效时有时间重新登录。';
function tool(args: object, name = 'planBooking') {
  const call = { id: 'only', type: 'function', function: { name, arguments: JSON.stringify(args) } };
  return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call] } }] });
}
const explain = () => tool({ topic: 'precheck' }, 'explain');
const reply = () => Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: answer } }] });
function fixture() {
  const assistant = createPlanAssistant({ now: () => now });
  const requests: any[] = [];
  const dates: string[] = [];
  const calls = { preferences: 0, matrix: 0, quote: 0 };
  const options: AgentOptions = {
    readPreferences: () => {
      calls.preferences++;
      return { courts: ['B7','B6','B4'], courtsNeeded: 2, weekdayWindow: ['14:00','16:00'], weekendWindow: ['16:00','18:00'] };
    },
    reads: {
      matrix: async date => {
        calls.matrix++;
        dates.push(date);
        return ['B7','B6','B4','B3'].map(name => ({ name, capacity: 1, rowList: [14,15,16,17].map(h => ({
          startTime: h + ':00', endTime: h + 1 + ':00', inventory: 1, inSell: 'AVALIABLE_FOR_SALE', price: 10000,
          originPrice: 10000, mergedCells: 1, commodityId: 'sku', reserveId: name + h, pieceId: h,
          lock: false, overdue: false, curUserOrder: null,
        })) }));
      },
      quote: async () => { calls.quote++; return 34000; },
    },
  };
  function say(text: string, output: object | typeof fetch, session = id, signal?: AbortSignal) {
    return assistant.reply(session, settings, DEFAULT_CONFIG, [{ role: 'user', content: text }], {
      ...options, signal,
      send: async (url, init) => {
        requests.push(JSON.parse(String(init?.body)));
        if (typeof output === 'function') return output(url, init);
        return tool(output);
      },
    });
  }
  return { say, requests, calls, dates, assistant };
}

function params(result: AgentReply, action: string) {
  assert.equal(result.action, action, JSON.stringify(result));
  assert.ok('params' in result);
  return result.params;
}

test('补条件时允许插问和查看视图，服务器记住需求，模型只收到状态提示与本轮原话', async () => {
  const { say, requests, calls } = fixture();
  const { window, ...partial } = plan;
  const first = await say('后天按 B7、B6 要两块，原价上限 460 元，帮我订场', partial);
  assert.deepEqual(first, { action: 'ask', text: questions.window });
  const chat = await say('为什么提前五分钟预检？', async () => reply());
  assert.deepEqual(chat, { action: 'text', text: answer });
  assert.deepEqual(await say('查看任务', async () => tool({}, 'listTasks')), { action: 'tasks' });
  assert.deepEqual(calls, { preferences: 0, matrix: 0, quote: 0 });
  const booked = params(await say('下午两点到四点', { ...supplement, window }), 'book');
  assert.equal(booked.maxPrice, 460);
  assert.deepEqual(booked.courts, plan.courts);
  assert.equal(requests.length, 4);
  assert.match(requests.at(-1).messages[0].content, /window|时段/);
  for (const body of requests.slice(1)) assert.doesNotMatch(JSON.stringify(body.messages), /460|B7|帮我订场/);
  assert.deepEqual(requests.at(-1).messages.slice(1), [{ role: 'user', content: '下午两点到四点' }]);
  assert.equal(calls.matrix, 1);
});

const saturday = { date: '2027-01-02', courts: ['B7', 'B6', 'B4'], courtsNeeded: 2, maxPrice: 500 };
const askDate = async () => tool({ field: 'date' }, 'ask');
const afternoon = '下午两点到四点';

async function awaitingWindow() {
  const f = fixture();
  const first = await f.say('周六按 B7、B6、B4 要两块，整单原价上限 500 元，帮我订场', {
    operation: 'new', mode: 'book', ...saturday, bookText: '帮我订场',
  });
  assert.deepEqual(first, { action: 'ask', text: questions.window });
  return f;
}

test('待补时段时插问预检，回答明确时段后模型误问日期，按原始周六条件查场一次', async () => {
  const { say, requests, calls, dates } = await awaitingWindow();
  const chat = await say('为什么要提前五分钟预检？', async () => reply());
  assert.deepEqual(chat, { action: 'text', text: answer });
  assert.equal(calls.matrix, 0);
  const result = await say(afternoon, askDate);
  assert.deepEqual(requests.map(body => body.tool_choice), ['required', 'auto', 'required']);
  assert.deepEqual(requests.at(-1).messages.slice(1), [{ role: 'user', content: afternoon }]);
  assert.deepEqual(params(result, 'book'), { ...saturday, window: ['14:00', '16:00'] });
  assert.ok('inventory' in result);
  assert.deepEqual(result.inventory?.selected, ['B7', 'B6']);
  assert.deepEqual(dates, [saturday.date]);
  assert.deepEqual(calls, { preferences: 0, matrix: 1, quote: 0 });
});

test('没有待补时段或本轮含歧义、改口、否定时，不把模型追问改成订场', async () => {
  const other = await awaitingWindow();
  assert.equal((await other.say(afternoon, askDate, id + '_other')).action, 'ask');
  assert.equal(other.calls.matrix, 0);
  for (const text of [
    '下午两点', '8点到10点', '14:30-16:30', '下午两点到四点半', '下午两点到四点或四点到六点',
    '0点到1点', '00:00到4点', '02:00到4点', '1 2点到四点', '14:00到16:00:30',
    '不是下午两点到四点', '下午两点到四点可以吗？', '周日下午两点到四点', '下午两点到四点，换个馆',
    '下午两点到四点，改成一块', '下午两点到四点，原价上限改成 300 元', '下午两点到四点，别订了',
  ]) {
    const { say, calls } = await awaitingWindow();
    assert.equal((await say(text, askDate)).action, 'ask', text);
    assert.equal(calls.matrix, 0, text);
  }
  const existing = fixture();
  params(await existing.say(start, plan), 'book');
  assert.equal((await existing.say(afternoon, askDate)).action, 'ask');
  assert.equal(existing.calls.matrix, 1);
});

test('待补时段时仍拒绝追问夹带授权字段，明确只查后补时段也只试算', async () => {
  const { say, calls } = await awaitingWindow();
  await assert.rejects(say(afternoon, async () => tool({ field: 'date', cardPay: true }, 'ask')), /未能识别/);
  assert.deepEqual(await say('先看看', askDate), { action: 'ask', text: questions.window });
  assert.equal(calls.matrix, 0);
  const result = await say('14:00-16:00。', askDate);
  assert.deepEqual(params(result, 'preview'), { ...saturday, window: plan.window });
  assert.equal(calls.matrix, 1);
});

test('按习惯时先排除再补缺，撤销后保留用户原话，分次重新补全', async () => {
  const { say, calls } = fixture();
  const first = await say('后天按老规矩，排除 B6，帮我订场', {
    operation: 'new', mode: 'book', date: plan.date, usePreferences: true, excludeCourts: ['B6'], bookText: '帮我订场',
  });
  assert.deepEqual(params(first, 'book').courts, ['B7', 'B4']);
  const weekend = await say('改到下周六', { ...modify, date: '2027-01-02' });
  assert.deepEqual(params(weekend, 'book').window, ['16:00', '18:00']);
  assert.equal(calls.preferences, 1);
  assert.deepEqual(await say('不按老规矩了', { ...modify, usePreferences: false }), { action: 'ask', text: questions.window });
  assert.deepEqual(await say('下午两点到四点', { ...supplement, window: plan.window }), { action: 'ask', text: questions.courts });
  assert.deepEqual(await say('按 B4、B7', { ...supplement, courts: ['B4','B7'] }), { action: 'ask', text: questions.courtsNeeded });
  const complete = params(await say('两块', { ...supplement, courtsNeeded: 2 }), 'book');
  assert.deepEqual(complete, { date: '2027-01-02', courts: ['B4','B7'], courtsNeeded: 2, window: plan.window });
  assert.deepEqual(calls, { preferences: 1, matrix: 3, quote: 0 });
});

test('手动说明的时段和上限优先，撤销习惯不删除它们，也不会偷读偏好', async () => {
  const { say, calls } = fixture();
  const text = '后天按老规矩，14 到 16 点，原价上限 460 元，帮我订场';
  const { courts, courtsNeeded, ...rest } = plan;
  params(await say(text, { ...rest, usePreferences: true }), 'book');
  const after = await say('不用老规矩，按 B6、B7 要两块', { ...modify, usePreferences: false, courts: ['B6','B7'], courtsNeeded });
  const result = params(after, 'book');
  assert.deepEqual(result.window, rest.window);
  assert.equal(result.maxPrice, 460);
  assert.deepEqual(result.courts, ['B6','B7']);
  assert.equal(calls.preferences, 1);
  assert.equal((await say('改到 2026-12-30', { ...modify, date: '2026-12-30', usePreferences: true })).action, 'ask');
  assert.equal(calls.preferences, 1);
});

test('价格改动和清除需要本人明确点名，改期时不能恢复或提高已改上限', async () => {
  const { say } = fixture();
  params(await say(start, plan), 'book');
  assert.equal(params(await say('把原价上限改成 350 元', { ...modify, maxPrice: 350 }), 'preview').maxPrice, 350);
  assert.equal((await say('改到 2026-12-30', { ...modify, date: '2026-12-30', maxPrice: 460 })).action, 'ask');
  assert.equal(params(await say('改到 2026-12-31', { ...modify, date: '2026-12-31' }), 'preview').maxPrice, 350);
  assert.equal(params(await say('取消原价上限', { ...modify, clearFields: ['maxPrice'] }), 'book').maxPrice, undefined);
});

test('同会话排队、不同会话独立，停止后即使模型悬挂也能马上继续，迟到回复不覆盖新草稿', { timeout: 3000 }, async () => {
  const { say, calls } = fixture();
  const stop = new AbortController();
  const entered = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Response>();
  params(await say(start, plan), 'book');
  const stopped = say('改到 2026-12-30', async () => { entered.resolve(); return late.promise; }, id, stop.signal);
  await entered.promise;
  let sent = false;
  const next = say('改到 2026-12-31', async () => { sent = true; return tool({ ...modify, date: '2026-12-31' }); });
  params(await say(start, plan, id + '_other'), 'book');
  assert.equal(sent, false);
  stop.abort();
  await assert.rejects(stopped, { name: 'AbortError' });
  assert.equal(params(await next, 'book').date, '2026-12-31');
  late.resolve(tool({ ...modify, date: '2026-12-30' }));
  await new Promise(resolve => setImmediate(resolve));
  const after = params(await say('把上限改成 420 元', { ...modify, maxPrice: 420 }), 'book');
  assert.equal(after.date, '2026-12-31');
  assert.equal(calls.matrix, 4);
});

test('解释请求使用 30 秒截止时间，解释超时不写会话和部分回答，最后一次有效草稿仍能继续', async t => {
  const { say, requests } = fixture();
  params(await say(start, plan), 'book');
  const deadline = new AbortController();
  const count = t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 30_000);
    return deadline.signal;
  });
  const finish = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<void>();
  const chat = say('为什么要预检', async (_, init) => {
    assert.equal(init?.signal, deadline.signal);
    entered.resolve();
    return finish.promise;
  });
  await entered.promise;
  deadline.abort();
  await assert.rejects(chat, /超时/);
  assert.equal(count.mock.callCount(), 1);
  count.mock.restore();
  finish.resolve(reply());
  await new Promise(resolve => setImmediate(resolve));
  const result = await say('改到 2026-12-30', { ...modify, date: '2026-12-30' });
  assert.equal(params(result, 'book').maxPrice, plan.maxPrice);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /最近问答主题|为什么要预检/);
});

test('未完成的新请求不恢复此前命中，模型擅自新建时保留已有草稿', async () => {
  const { say, calls } = fixture();
  params(await say(start, plan), 'book');
  assert.equal((await say('改到明天', { ...plan, date: '2026-12-28' })).action, 'ask');
  const old = params(await say('原价上限调到420元', { ...modify, maxPrice: 420 }), 'book');
  assert.equal(old.date, plan.date);
  assert.equal((await say('重新开始，后天帮我订场', {
    operation: 'new', date: plan.date, mode: 'book', bookText: '帮我订场',
  })).action, 'ask');
  assert.equal((await say('就订刚才那两块', { ...supplement, useSelected: true })).action, 'ask');
  assert.equal(calls.matrix, 2);
});

const branchText = '够就订，差一块就捡漏';
const conditional = { ...plan, mode: 'conditional', ifAvailable: 'book', bookText: '够就订',
  shortBy: 1, ifInsufficient: 'watch', watchText: '差一块就捡漏' };
const branchRequest = start.replace('帮我订场', branchText);

test('明确只查压住旧的条件分支，模型重复旧模式也不能在下一轮恢复订场', async () => {
  const { say } = fixture();
  params(await say(branchRequest, conditional), 'book');
  params(await say('只查余场', { ...modify, mode: 'conditional' }), 'preview');
  params(await say('改到 2026-12-30', { ...modify, date: '2026-12-30' }), 'preview');
});

test('修改时漏掉单价、新金额或新的精确缺口，禁止按旧条件继续办理', async () => {
  for (const change of ['每块最多 150 元', '原价限制三百元', '改为差两块才捡漏', '不够就别捡漏']) {
    const { say, calls } = fixture();
    params(await say(branchRequest, conditional), 'book');
    const result = await say('改到 2026-12-30，' + change, { ...modify, date: '2026-12-30' });
    assert.equal(result.action, 'ask', change);
    assert.equal(calls.matrix, 1);
  }
});

test('用户否定旧捡漏分支后不再复用，主动改为任意缺口才取消 shortBy', async () => {
  const { say, assistant } = fixture();
  params(await say(branchRequest, conditional), 'book');
  const send = (text: string, change: object) => assistant.reply(id, settings, DEFAULT_CONFIG, [{ role: 'user', content: text }], {
    send: async () => tool({ ...modify, ...change }),
    reads: {
      matrix: async () => plan.courts.map(name => ({ name, capacity: 1, rowList: [14,15].map(h => ({
        startTime: h + ':00', endTime: h + 1 + ':00', inventory: 0, inSell: 'AVALIABLE_FOR_SALE',
        price: 10000, originPrice: 10000, mergedCells: 1, commodityId: 'sku', reserveId: name + h,
        pieceId: h, lock: false, overdue: false, curUserOrder: null,
      })) })),
      quote: async () => assert.fail('不询价'),
    },
  });
  params(await send('改到 2026-12-30', { date: '2026-12-30' }), 'preview');
  params(await send('只要不够就捡漏', {
    mode: 'conditional', ifInsufficient: 'watch', watchText: '不够就捡漏',
  }), 'watch');
  const result = await send('改到 2026-12-31，先别挂捡漏，凑齐就订', {
    date: '2026-12-31', mode: 'conditional', ifAvailable: 'book', bookText: '凑齐就订',
  });
  assert.ok(result.action === 'preview' || result.action === 'ask', JSON.stringify(result));
});

test('跨馆请求失败后切回原馆，不能复活旧草稿', async () => {
  const { say, assistant } = fixture();
  params(await say(start, plan), 'book');
  await assert.rejects(assistant.reply(id, settings, { ...DEFAULT_CONFIG, stadiumId: 8123 }, [{ role: 'user', content: '看看任务' }], {
    reads: { matrix: async () => [], quote: async () => null }, send: async () => new Response(null, { status: 503 }),
  }), /不可用/);
  assert.equal((await say('改到 2026-12-30', { ...modify, date: '2026-12-30' })).action, 'ask');
});

test('讨论、否定修改和已挂任务不能触发新卡片，改到周日时原限额不变', async () => {
  const { say, calls } = fixture();
  params(await say(branchRequest, conditional), 'book');
  for (const [text, patch] of [
    ['你觉得上限改成 480 元如何？', { maxPrice: 480 }],
    ['不要把原价上限改成500元', { maxPrice: 500 }],
    ['不是说要改到明天', { date: '2026-12-28' }],
    ['帮我修改已挂任务的间隔到 15 秒', { intervalSeconds: 15 }],
    ['取消预约', {}], ['换成别的馆，其他不变', {}], ['帮我解释捡漏', {}],
  ] as const) assert.equal((await say(text, { ...modify, ...patch })).action, 'ask', text);
  assert.equal((await say('为什么要预检', async () => reply())).action, 'text');
  assert.deepEqual(await say('你好', () => assert.fail('问候不应请求模型')), { action: 'text', text: (await import('./modules/badminton/agent/conversation.ts')).localAnswer('greeting') });
  assert.equal(calls.matrix, 1);
  const next = params(await say('改到周日', { ...modify, date: '2027-01-03' }), 'book');
  assert.deepEqual(next, { date: '2027-01-03', window: plan.window, courts: plan.courts, courtsNeeded: 2, maxPrice: 460 });
});

test('撤销卡价筛选后只按原价处理，未点名清除的原价上限继续有效', async () => {
  const { say, calls } = fixture();
  const bookText = '整单卡价低于 340 元才订';
  const quoted = { ...plan, bookText, cardMaxYuan: 340, cardStrict: true };
  params(await say(start.replace('帮我订场', bookText), quoted), 'preview');
  const cleared = params(await say('取消卡价限制', { ...modify, clearFields: ['cardMaxYuan'] }), 'book');
  assert.equal(cleared.maxPrice, 460);
  assert.equal(calls.quote, 1);
  assert.equal(calls.matrix, 2);
});

const futureRequest = '后天 14 到 16 点，按 B7、B6 要两块，帮我挂捡漏，每次都必须满足整单卡价不超过 430 元';
const askAction = async () => tool({ field: 'action' }, 'ask');

function checkFuturePrice(result: AgentReply, calls: ReturnType<typeof fixture>['calls']) {
  assert.ok(result.action === 'ask');
  assert.match(result.text, /不能持续按卡价筛选.*本次卡价.*仅按原价/);
  assert.deepEqual(Object.keys(result).sort(), ['action', 'text']);
  assert.deepEqual(calls, { preferences: 0, matrix: 0, quote: 0 });
}

test('明确要求持续卡价时不加载模型配置，也不查询场馆', async () => {
  const assistant = createPlanAssistant({ now: () => now });
  const unexpected = () => assert.fail('不应加载模型、提取偏好、查场或询价');
  const options = { send: unexpected, readPreferences: unexpected, reads: { matrix: unexpected, quote: unexpected } };
  for (const content of [
    futureRequest, '帮我定时抢场，每一轮都要求整单卡价低于３９０元',
    '帮我挂捡漏，每次执行时，整单卡价必须不超过 390 元',
    '挂捡漏，整单卡价不超过 390 元，每次执行都必须满足',
    '帮我挂捡漏，不用扣卡，但每次都必须满足整单卡价不超过 430 元',
    '定时抢场，以后都要按卡价筛选',
  ]) {
    const result = await assistant.reply(id, unexpected, DEFAULT_CONFIG, [{ role: 'user', content }], options);
    assert.equal(result.action, 'ask', content);
    assert.match(result.text, /不能持续按卡价筛选.*本次卡价.*仅按原价/, content);
  }
});

test('持续卡价本地追问不抢走即时询价、原价、授权、否定和普通问答', async () => {
  for (const content of [
    '挂捡漏，每次都要满足整单原价不超过 430 元', '挂捡漏，每次都要扣卡不超过 430 元',
    '捡漏前只查本次卡价，不超过 430 元再说', '不要挂捡漏，每次都要整单卡价不超过 430 元',
    '定时任务不用每次都满足整单卡价不超过 430 元', '帮我捡漏，每次都要每块卡价不超过 200 元',
    '别每次都要求整单卡价不超过 430 元，挂捡漏只看原价', '帮我停掉捡漏任务，每次都要求卡价不超过 430 元的那个',
    '为什么捡漏每次都需要卡价不超过 400 元', '举例说“挂捡漏，每次都要整单卡价低于 430 元”',
  ]) {
    const { say, requests } = fixture();
    assert.deepEqual(await say(content, askAction), { action: 'ask', text: questions.action }, content);
    assert.equal(requests.length, 1, content);
  }
});

test('已有捡漏草稿时只补持续卡价也要说明限制，原草稿仍能改间隔', async () => {
  const { say, requests, calls } = fixture();
  const { bookText, ...base } = plan;
  const first = params(await say(start.replace(bookText, '帮我挂捡漏'), {
    ...base, mode: 'watch', watchText: '帮我挂捡漏',
  }), 'watch');
  checkFuturePrice(await say('以后每次都要整单卡价不超过 380 元', { ...modify, cardMaxYuan: 380 }), calls);
  assert.deepEqual(params(await say('捡漏间隔改成 15 秒', {}), 'watch'), { ...first, intervalMs: 15000 });
  assert.equal(requests.length, 1);
});

test('持续卡价追问不覆盖此前待补时段的订场条件', async () => {
  const pending = await awaitingWindow();
  checkFuturePrice(await pending.say(futureRequest, askAction), pending.calls);
  const completed = await pending.say(afternoon, { ...supplement, window: plan.window });
  assert.deepEqual(params(completed, 'book'), { ...saturday, window: plan.window });
});

test('本次整单卡价达标才订，仍查库存和报价，不误判为持续卡价', async () => {
  const { say, calls } = fixture();
  const bookText = '整单卡价不超过 340 元才订';
  const result = await say(start.replace(plan.bookText, bookText), { ...plan, bookText, cardMaxYuan: 340 });
  assert.equal(params(result, 'book').maxPrice, plan.maxPrice);
  assert.deepEqual(calls, { preferences: 0, matrix: 1, quote: 1 });
});

test('失败的库存请求不会覆盖旧草稿，之后仍按原日期和时段处理', async () => {
  const { say, assistant } = fixture();
  params(await say(start, plan), 'book');
  await assert.rejects(assistant.reply(id, settings, DEFAULT_CONFIG, [{ role: 'user', content: '改到 2026-12-31' }], {
    send: async () => tool({ ...modify, date: '2026-12-31' }),
    reads: { matrix: async () => { throw new Error('private-error'); }, quote: async () => null },
  }), /未能确认完整场次/);
  const next = params(await say('原价上限改成 410 元', { ...modify, maxPrice: 410 }), 'book');
  assert.equal(next.date, plan.date);
  assert.deepEqual(next.window, plan.window);
});

test('模型错误追问时也要保留明确只查要求，改期不恢复订场', async () => {
  const { say } = fixture();
  params(await say(branchRequest, conditional), 'book');
  assert.equal((await say('先看看', async () => tool({ field: 'action' }, 'ask'))).action, 'ask');
  params(await say('改到 2026-12-30', { ...modify, date: '2026-12-30' }), 'preview');
});

test('中文间隔也走快捷修改，不能通过引用旧摘要修改已挂任务', async () => {
  const { say, requests, calls } = fixture();
  const { bookText, ...base } = plan;
  params(await say(start.replace('帮我订场', '直接捡漏'), { ...base, mode: 'watch', watchText: '直接捡漏' }), 'watch');
  const changed = params(await say('把捡漏间隔改成十五秒', {}), 'watch');
  assert.equal(changed.intervalMs, 15000);
  assert.equal(requests.length, 1);
  assert.equal(calls.matrix, 0);
  assert.equal((await say('把已挂任务的间隔改成 12 秒', { ...modify, intervalSeconds: 12 })).action, 'ask');
});

test('多轮零散逐项追问即使模型误调 ask 也能稳步补齐，不泄露旧值也不死循环', async () => {
  const { say, requests, calls } = fixture();
  assert.deepEqual(await say('订29号的场地', askAction), { action: 'ask', text: questions.window });
  assert.deepEqual(await say('14到16', askDate), { action: 'ask', text: questions.courts });
  assert.match(requests.at(-1).messages[0].content, /已确定：日期、操作方式/);
  assert.doesNotMatch(requests.at(-1).messages[0].content, /订29号|14:00|B7/);

  assert.deepEqual(await say('B7', askDate), { action: 'ask', text: questions.courtsNeeded });
  assert.match(requests.at(-1).messages[0].content, /已确定：日期、时段、操作方式/);
  assert.doesNotMatch(requests.at(-1).messages[0].content, /订29号|14:00|14到16/);
  const result = await say('1', askAction);
  assert.deepEqual(params(result, 'book'), {
    date: '2026-12-29', window: ['14:00', '16:00'], courts: ['B7'], courtsNeeded: 1,
  });
  assert.equal(calls.matrix, 1);
});

test('先说日期再说定时抢等乱序逐项追问、裸日号、小写场号和冗余旧模式都能正常推进', async () => {
  // 场景一：首轮只说日期，次轮先补操作方式，再逐项补齐，全程即使模型误调 ask 也推进到出卡。
  const a = fixture();
  assert.deepEqual(await a.say('30号', askAction), { action: 'ask', text: questions.window });
  assert.deepEqual(await a.say('定时抢', askDate), { action: 'ask', text: questions.window });
  assert.deepEqual(await a.say('14到16', askAction), { action: 'ask', text: questions.courts });
  assert.deepEqual(await a.say('B7, B6', askDate), { action: 'ask', text: questions.courtsNeeded });
  const scheduled = await a.say('两块', askAction);
  assert.deepEqual(params(scheduled, 'release'), {
    date: '2026-12-30', window: ['14:00', '16:00'], courts: ['B7', 'B6'], courtsNeeded: 2,
    mode: 'release', daysBefore: 2, at: '07:00:00',
  });
  assert.equal(a.calls.matrix, 0);

  // 场景二：追问日期时回复裸数字“30”；追问场地时模型误填 new、小写场号和重复旧 mode。
  const b = fixture();
  assert.deepEqual(await b.say('定时抢', askDate), { action: 'ask', text: questions.date });
  assert.deepEqual(await b.say('30', askAction), { action: 'ask', text: questions.window });
  assert.deepEqual(await b.say('14到16', { operation: 'new', mode: 'release', window: ['14:00', '16:00'] }), { action: 'ask', text: questions.courts });
  assert.deepEqual(await b.say('b7', { operation: 'supplement', mode: 'release', courts: ['b7'] }), { action: 'ask', text: questions.courtsNeeded });
  const one = await b.say('单场', { operation: 'supplement', mode: 'release', courtsNeeded: 1 });
  assert.deepEqual(params(one, 'release'), {
    date: '2026-12-30', window: ['14:00', '16:00'], courts: ['B7'], courtsNeeded: 1,
    mode: 'release', daysBefore: 2, at: '07:00:00',
  });
});

test('待补块数时改为只查，模型误问日期也只追问块数，补齐后仅试算', async () => {
  const { say, requests, calls, dates } = fixture();
  const window = ['16:00', '18:00'];
  const courts = ['B4', 'B3'];
  assert.deepEqual(await say('订31号的场地', async () => tool({ field: 'window' }, 'ask')), { action: 'ask', text: questions.window });
  assert.deepEqual(await say('16到18', { ...supplement, window }), { action: 'ask', text: questions.courts });
  assert.deepEqual(await say('B4、B3', { ...supplement, courts }), { action: 'ask', text: questions.courtsNeeded });
  assert.deepEqual(await say('只查余场，先别下单', askDate), { action: 'ask', text: questions.courtsNeeded });
  assert.deepEqual(calls, { preferences: 0, matrix: 0, quote: 0 });
  const result = await say('两块', { ...supplement, courtsNeeded: 2 });
  assert.deepEqual(params(result, 'preview'), { date: '2026-12-31', window, courts, courtsNeeded: 2 });
  assert.ok('inventory' in result);
  assert.deepEqual(result.inventory?.selected, courts);
  assert.equal(result.inventory?.totalPrice, 40000);
  assert.deepEqual(dates, ['2026-12-31']);
  assert.equal(calls.quote, 0);
  assert.equal(requests.length, 5);
});

test('只查仍须补齐真正缺少的日期，改期或附加价格条件时不套用原追问', async () => {
  const { say, calls } = fixture();
  assert.deepEqual(await say('帮我订场', askDate), { action: 'ask', text: questions.date });
  assert.deepEqual(await say('先别订场，只查余场。', askAction), { action: 'ask', text: questions.date });
  assert.equal(calls.matrix, 0);
  const pending = await awaitingWindow();
  assert.deepEqual(await pending.say('只查余场，日期改到周日还是周一？', askDate), { action: 'ask', text: questions.date });
  assert.deepEqual(await pending.say('只查余场，预算怎么算？', askAction), { action: 'ask', text: questions.action });
  await assert.rejects(pending.say('只查余场，先别下单', async () => tool({ field: 'date', cardPay: true }, 'ask')), /未能识别/);
  assert.equal(pending.calls.matrix, 0);
});

test('多轮追问兜底不放过带否定、疑问、多余条件或越权字段的消息', async () => {
  const f = fixture();
  assert.deepEqual(await f.say('订29号的场地', askAction), { action: 'ask', text: questions.window });
  assert.deepEqual(await f.say('14到16', askDate), { action: 'ask', text: questions.courts });
  for (const text of ['B7可以吗？', '不要B7', 'B7或者B6，改成明天', 'B7，预算200元']) {
    assert.deepEqual(await f.say(text, askAction), { action: 'ask', text: questions.action }, text);
  }
  await assert.rejects(f.say('B7', async () => tool({ field: 'date', cardPay: true }, 'ask')), /未能识别/);
  assert.equal(f.calls.matrix, 0);
});

test('公历节日、传统节日与相对时段平移在薄守卫下正常出卡，传统节日附核对提示且仍拦截无依据偷改', async () => {
  const f = fixture();
  const mayDay = await f.say('五一 14 到 16 点，按 B7、B6 要两块，帮我订场', {
    ...plan, date: '2027-05-01', maxPrice: undefined,
  });
  assert.equal(params(mayDay, 'book').date, '2027-05-01');
  assert.ok('timing' in mayDay && !mayDay.timing.includes('日期没能自动核对'));

  const shifted = await f.say('推迟一小时', { ...modify, window: ['15:00', '17:00'] });
  assert.deepEqual(params(shifted, 'book').window, ['15:00', '17:00']);

  const lunar = await f.say('改到除夕', { ...modify, date: '2027-02-05' });
  assert.equal(params(lunar, 'book').date, '2027-02-05');
  assert.ok('timing' in lunar && lunar.timing.includes('日期没能自动核对'));

  // 本轮未提时段却由模型偷改时段，仍被拦截追问。
  assert.equal((await f.say('改到 2026-12-30', { ...modify, date: '2026-12-30', window: ['16:00', '18:00'] })).action, 'ask');
});

test('多时段备选支持捡漏、白天分区分窗定时与按顺序查场命中，单次只读一次同日矩阵', async () => {
  const f = fixture();
  const windows: [string, string][] = [['14:00', '16:00'], ['16:00', '18:00']];
  // 多时段捡漏草稿
  const watchMulti = await f.say('后天 14 到 16 点或 16 到 18 点，按 B7、B6 要两块，帮我挂捡漏', {
    operation: 'new', mode: 'watch', date: '2026-12-29', windows, courts: ['B7', 'B6'], courtsNeeded: 2, watchText: '帮我挂捡漏',
  });
  assert.deepEqual(params(watchMulti, 'watch').windows, windows);
  assert.equal(f.calls.matrix, 0);

  // 白天分区分窗多时段定时抢场草稿
  const releaseMulti = await f.say('重新开始，下周六 14 到 16 点或 16 到 18 点，按 B7、B6 要两块，帮我定时抢', {
    operation: 'new', mode: 'release', date: '2027-01-02', windows, courts: ['B7', 'B6'], courtsNeeded: 2, releaseText: '帮我定时抢',
  });
  const relParams = params(releaseMulti, 'release');
  assert.deepEqual(relParams.windows, windows);
  assert.equal(relParams.zoneFirst, true);

  // 多时段立即订场：首时段满场、第二时段可订时，只拉一次矩阵并命中第二时段
  let matrixReads = 0;
  const hitSecond = await f.assistant.reply('multi_book_session_01', settings, DEFAULT_CONFIG, [{
    role: 'user', content: '后天 14 到 16 点或 16 到 18 点，按 B7、B6 要两块，帮我订场',
  }], {
    send: async () => tool({
      operation: 'new', mode: 'book', date: '2026-12-29', windows, courts: ['B7', 'B6'], courtsNeeded: 2, bookText: '帮我订场',
    }),
    reads: {
      matrix: async () => {
        matrixReads++;
        return ['B7', 'B6'].map(name => ({ name, capacity: 1, rowList: [14, 15, 16, 17].map(h => ({
          startTime: h + ':00', endTime: h + 1 + ':00', inventory: h >= 16 ? 1 : 0,
          inSell: 'AVALIABLE_FOR_SALE', price: 10000, originPrice: 10000, mergedCells: 1,
          commodityId: 'sku', reserveId: name + h, pieceId: h, lock: false, overdue: false, curUserOrder: null,
        })) }));
      },
      quote: async () => null,
    },
  });
  assert.equal(matrixReads, 1, '同日多时段共用一次矩阵请求');
  assert.deepEqual(params(hitSecond, 'book').window, ['16:00', '18:00']);
  assert.ok('timing' in hitSecond && hitSecond.timing.includes('16:00–18:00'));
});
