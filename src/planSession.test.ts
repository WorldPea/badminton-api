import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from './config.ts';
import { agentSettings } from './modules/badminton/agent/client.ts';
import { createBookingAssistant } from './modules/badminton/agent/assistant.ts';
import { createPlanAssistant } from './modules/badminton/agent/planSession.ts';
import type { Preferences } from './modules/badminton/agent/preferences.ts';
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
function fixture(clock = () => now) {
  const assistant = createPlanAssistant({ now: clock });
  const requests: any[] = [];
  const dates: string[] = [];
  const calls = { preferences: 0, matrix: 0, quote: 0 };
  const stock = { free: ['B7','B6','B4','B3'] };
  const habits: { current?: Preferences } = { current: {
    courts: ['B7','B6','B4'], courtsNeeded: 2, weekdayWindow: ['14:00','16:00'], weekendWindow: ['16:00','18:00'],
  } };
  const options: AgentOptions = {
    readPreferences: () => {
      calls.preferences++;
      return habits.current;
    },
    reads: {
      matrix: async date => {
        calls.matrix++;
        dates.push(date);
        const time = (h: number) => String(h).padStart(2, '0') + ':00';
        return ['B7','B6','B4','B3'].map(name => ({ name, capacity: 1, rowList: [8,9,14,15,16,17,20,21].map(h => ({
          startTime: time(h), endTime: time(h + 1), inventory: Number(stock.free.includes(name)), inSell: 'AVALIABLE_FOR_SALE', price: 10000,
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
  function choose(content: string, choice?: string, session = id, stadiumId = DEFAULT_CONFIG.stadiumId, signal?: AbortSignal) {
    return assistant.reply(session, () => assert.fail('本地补答不读取模型配置'), { ...DEFAULT_CONFIG, stadiumId },
      [{ role: 'user', content }], { ...options, choice, signal });
  }
  return { say, choose, requests, calls, dates, assistant, stock, habits };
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

test('库存查询失败保留已核实的改期和降价，撤销旧命中，重新试算不重复追问', async () => {
  const { say, assistant } = fixture();
  params(await say(start, plan), 'book');
  await assert.rejects(assistant.reply(id, settings, DEFAULT_CONFIG, [{ role: 'user', content: '改到 2026-12-31，原价上限改成350元' }], {
    send: async () => tool({ ...modify, date: '2026-12-31', maxPrice: 350 }),
    reads: { matrix: async () => { throw new Error('private-error'); }, quote: async () => null },
  }), /未能确认完整场次/);
  assert.equal((await say('就订刚才那两块', { ...modify, useSelected: true })).action, 'ask');
  const retry = params(await say('再查一下', async () => assert.fail('按已知条件重查无需模型')), 'preview');
  assert.deepEqual(retry, { date: '2026-12-31', window: plan.window, courts: plan.courts, courtsNeeded: 2, maxPrice: 350 });
  assert.equal(params(await say('原价上限改成 410 元', { ...modify, maxPrice: 410 }), 'preview').date, '2026-12-31');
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

const sunday = '2027-01-03';
const am = ['08:00', '10:00'];
const pm = ['20:00', '22:00'];
const openText = '周六14到16点，按B7、B6、B4要两块，原价上限400元，帮我订场';
const openPlan = { ...plan, ...saturday, maxPrice: 400 };
const moveText = '改到周日8到10点';
const movePatch = { ...modify, date: sunday, window: pm };

function choices(reply: AgentReply) {
  assert.ok(reply.action === 'ask' && reply.options, JSON.stringify(reply));
  assert.match(reply.text, /上午|08:00/);
  assert.deepEqual(reply.options.map(o => o.text), ['08:00–10:00', '20:00–22:00']);
  assert.deepEqual(reply.options.map(o => o.label), ['上午 08:00–10:00', '晚上 20:00–22:00']);
  assert.notEqual(reply.options[0].choiceId, reply.options[1].choiceId);
  for (const option of reply.options) {
    assert.match(option.choiceId, /^[\w:-]{1,64}$/);
    assert.deepEqual(Object.keys(option).sort(), ['choiceId', 'label', 'text']);
  }
  return reply.options;
}

function expired(reply: AgentReply) {
  assert.ok(reply.action === 'ask' && !Object.hasOwn(reply, 'options'));
  assert.match(reply.text, /过期/);
}

test('非法追问字段不参与首轮、补答和调价纠正', async () => {
  for (const field of [3, '自定义', 'constructor', ['window']]) {
    const bad = async () => tool({ field }, 'ask');
    await assert.rejects(fixture().say('订29号', bad), /未能识别/);
    const f = await awaitingWindow();
    await assert.rejects(f.say(afternoon, bad), /未能识别/);
    await assert.rejects(f.say('预算减50', bad), /未能识别/);
    assert.equal(f.calls.matrix, 0);
  }
});

test('暂停与只查对追问、问答、视图和计划均生效，暂停后不能改期恢复订场', async () => {
  for (const output of [askAction, explain, async () => tool({}, 'listTasks'), { ...modify, mode: 'book' }]) {
    const f = fixture();
    await f.say(start, plan);
    const paused = await f.say('先别订了', output);
    assert.ok(paused.action === 'ask' || paused.action === 'preview');
    assert.equal(f.requests.length, 2);
    params(await f.say('改到周日', { ...modify, date: sunday }), 'preview');
  }
  const f = fixture();
  await f.say(openText, openPlan);
  assert.deepEqual(await f.say('只查任务', async () => tool({}, 'listTasks')), { action: 'tasks' });
  assert.deepEqual(params(await f.say('不要订 B6', { ...modify, excludeCourts: ['B6'] }), 'book').courts, ['B7','B4']);
  assert.equal((await f.say('“先别订了”是什么意思', async () => reply())).action, 'text');
  params(await f.say('改到周日', { ...modify, date: sunday }), 'book');
});

test('条件否定只删对应分支，不能从间隔捷径复活或误删够场订场', async () => {
  for (const output of [askAction, explain, async () => tool({}, 'listTasks'),
    { ...modify, mode: 'conditional', ifAvailable: 'book', bookText: '够就订' }]) {
    const f = fixture();
    f.stock.free = ['B7'];
    params(await f.say(branchRequest, conditional), 'watch');
    const stopped = await f.say('够就订，但别挂', output);
    assert.ok(stopped.action === 'ask' || stopped.action === 'preview');
    assert.equal((await f.say('间隔改成15秒', {})).action, 'ask');
    params(await f.say('改到周日', { ...modify, date: sunday }), 'preview');
    f.stock.free = plan.courts;
    await f.say('不够就不订', { ...modify, mode: 'conditional' });
    params(await f.say('改到周六', { ...modify, date: saturday.date }), 'book');
  }
  const f = fixture();
  await f.say(openText.replace('帮我订场', '直接捡漏'), { ...openPlan, bookText: undefined, mode: 'watch', watchText: '直接捡漏' });
  assert.equal((await f.say('改到周日，不够就捡漏', { ...modify, date: sunday })).action, 'ask');
  await f.say('不要挂任务了', async () => tool({}, 'listTasks'));
  assert.equal((await f.say('间隔改为15秒', {})).action, 'ask');
  params(await f.say('改到周日', { ...modify, date: sunday }), 'preview');
});

test('够场仍订、取消捡漏时，模型误问日期也按原日期和场地重查', async () => {
  for (const text of ['够就订，但别挂', '凑齐就订，不用捡漏']) {
    const f = fixture();
    f.stock.free = ['B7'];
    params(await f.say(branchRequest, conditional), 'watch');
    const stopped = await f.say(text, askDate);
    assert.deepEqual(params(stopped, 'preview'), {
      date: plan.date, window: plan.window, courts: plan.courts, courtsNeeded: 2, maxPrice: 460,
    });
    assert.deepEqual(f.dates, [plan.date, plan.date]);
    assert.equal(f.requests.length, 2);
    assert.equal((await f.say('间隔改成15秒', {})).action, 'ask');
    f.stock.free = plan.courts;
    params(await f.say('改到周日', { ...modify, date: sunday }), 'book');
  }
});

test('仅在原方案已含够场订场且其余条件不变时才能纠正捡漏分支误问', async () => {
  for (const text of ['够就订，但别挂任务，可以吗？', '够就订，但别挂，改到周日', '够就订，但别挂，原价上限300元']) {
    const f = fixture();
    await f.say(branchRequest, conditional);
    assert.equal((await f.say(text, askDate)).action, 'ask', text);
    assert.equal(f.calls.matrix, 1);
  }
  const g = fixture();
  await g.say(openText.replace('帮我订场', '帮我捡漏'), { ...openPlan, mode: 'watch', bookText: undefined, watchText: '帮我捡漏' });
  assert.equal((await g.say('够就订，但别挂', askDate)).action, 'ask');
  assert.equal(g.calls.matrix, 0);
  const h = fixture();
  await h.say(branchRequest, conditional);
  await assert.rejects(h.say('够就订，但别挂', async () => tool({ field: 'date', confirm: true }, 'ask')), /未能识别/);
  assert.equal(h.calls.matrix, 1);
});

test('仅纠正有明确依据的单项改口，拒绝完整回声和动作偷换', async () => {
  for (const patch of [{ operation: 'new' }, supplement, { ...modify, mode: 'book' }]) {
    const f = fixture();
    await f.say(start, plan);
    const moved = params(await f.say('改预约周日', { ...patch, date: sunday }), 'book');
    assert.equal(moved.date, sunday);
    assert.equal(moved.maxPrice, 460);
    for (const output of [{ ...modify, date: saturday.date }, { ...modify, date: saturday.date, mode: 'book' }]) {
      assert.equal((await f.say('改为周六捡漏', output)).action, 'ask');
    }
    assert.equal((await f.say('改到周六', { ...plan, date: saturday.date })).action, 'ask');
    assert.equal(f.calls.matrix, 2);
  }
});

test('否定重开不撤销习惯，转述和提问不创建新方案', async () => {
  const f = fixture();
  await f.say('后天按老规矩，帮我订场', { operation: 'new', mode: 'book', date: plan.date, usePreferences: true, bookText: '帮我订场' });
  for (const text of ['不要重新开始，改到周六', '不是重开，改到周六']) {
    const result = params(await f.say(text, { ...modify, date: saturday.date }), 'book');
    assert.deepEqual(result.window, ['16:00','18:00']);
    assert.deepEqual(result.courts, saturday.courts);
  }
  assert.equal((await f.say('你说的“重新开始”是什么意思', async () => reply())).action, 'text');
  for (const text of ['不要重新开始', '要不要重新开始？']) {
    assert.equal((await f.say(text, { operation: 'new' })).action, 'ask');
  }
  assert.equal((await f.say('不要重新开始', modify)).action, 'ask');
  params(await f.say('改到周日', { ...modify, date: sunday }), 'book');
  assert.equal(f.calls.preferences, 1);
});

test('相对调价按分接管，误追问、漏填或报增量时均使用新上限，非法字段拒绝', async () => {
  for (const output of [askAction, modify, { ...modify, maxPrice: 50 }, { ...modify, maxPrice: 450 }]) {
    const f = fixture();
    await f.say(openText, openPlan);
    assert.equal(params(await f.say('预算加 50', output), 'book').maxPrice, 450);
    assert.equal(params(await f.say('改到周日', { ...modify, date: sunday }), 'book').maxPrice, 450);
    assert.equal(f.requests.length, 3);
    assert.doesNotMatch(f.requests.at(-1).messages[0].content, /450|B6/);
  }
  const f = fixture();
  await f.say(openText, openPlan);
  await f.assistant.editMaxPrice(id, DEFAULT_CONFIG, 399.03);
  assert.equal(params(await f.say('整单原价上限提高0.01元', askDate), 'preview').maxPrice, 399.04);
  assert.equal(params(await f.say('预算降到350元', { ...modify, maxPrice: 350 }), 'preview').maxPrice, 350);
  assert.equal(params(await f.say('原价最多50元', { ...modify, maxPrice: 50 }), 'preview').maxPrice, 50);
  for (const name of ['ask','planBooking']) {
    const args = name === 'ask' ? { field: 'action' } : modify;
    await assert.rejects(f.say('预算加50', async () => tool({ ...args, cardPay: true }, name)), /未能识别/);
  }
});

test('减价兼容带负号的增量，方向和金额必须与本轮原话相符', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  for (const [text, maxPrice] of [['预算加20', -20], ['预算减20', -21], ['原价降到350元', -350]] as const) {
    assert.equal((await f.say(text, { ...modify, maxPrice })).action, 'ask', text);
  }
  assert.equal(f.calls.matrix, 1);
  assert.equal(params(await f.say('预算加50元', { ...modify, maxPrice: 50 }), 'book').maxPrice, 450);
  assert.equal(params(await f.say('原价上限再减20元', { ...modify, maxPrice: -20 }), 'book').maxPrice, 430);
  assert.equal(params(await f.say('预算减0.01元', { ...modify, maxPrice: -0.01 }), 'book').maxPrice, 429.99);
  assert.equal(params(await f.say('改到周日', askDate), 'book').maxPrice, 429.99);
});

test('可疑增量与错误回声不按绝对值入草稿，无基准时不读旧方案或报价', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  for (const text of ['别把预算加 50','预算加50元？','预算不要加50','每块原价多50元','卡价加50元','预算减500元',
    '预算上调100.01元','预算加50或加20元','原价加0.001元','预算加50，卡价不变','预算加50，改到周日']) {
    assert.equal((await f.say(text, { ...modify, maxPrice: 50 })).action, 'ask', text);
  }
  assert.equal((await f.say('预算加50', { ...modify, maxPrice: 410 })).action, 'ask');
  assert.equal(f.calls.matrix, 1);
  assert.equal(params(await f.say('改到周日', { ...modify, date: sunday }), 'book').maxPrice, 400);
  await f.say('重新开始，周六帮我订场', { operation: 'new', date: saturday.date, mode: 'book', bookText: '帮我订场' });
  const unknown = await f.say('预算加50', askAction);
  assert.ok(unknown.action === 'ask' && /原价/.test(unknown.text));
  assert.equal(f.calls.matrix, 2);
  const g = fixture();
  await g.say(start.replace('原价上限 460 元，',''), { ...plan, maxPrice: undefined });
  assert.equal((await g.say('加50元', { ...modify, maxPrice: 50 })).action, 'ask');
  assert.equal(g.calls.matrix, 1);
});

test('口语调价不能把变化量写成上限，时间连接符和“至多”不算增减', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  for (const text of ['降价50元', '原价加个50元', '多花50元', '别把预算减去50元', '预算调高50元？', '原价上限多出50元']) {
    assert.equal((await f.say(text, { ...modify, maxPrice: 50 })).action, 'ask', text);
  }
  assert.equal(f.calls.matrix, 1);
  assert.equal(params(await f.say('预算减去50元', { ...modify, maxPrice: 50 }), 'preview').maxPrice, 350);
  assert.equal(params(await f.say('原价调高50元', askDate), 'book').maxPrice, 400);
  assert.equal(params(await f.say('原价至多420元', { ...modify, maxPrice: 420 }), 'book').maxPrice, 420);
  choices(await f.say('改成8点-10', askDate));
  assert.equal(params(await f.choose('晚上'), 'book').maxPrice, 420);
});

test('取消或排除一个时段不生成选项，也不能把被拒绝的明确时段写回草稿', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  for (const text of ['取消8到10点', '撤销8到10点', '不打8到10点', '8到10点都不要', '取消晚上8到10点', '不要晚上8到10点']) {
    for (const output of [askDate, { ...modify, window: pm }]) {
      const answer = await f.say(text, output);
      assert.ok(answer.action === 'ask' && !Object.hasOwn(answer, 'options'), text);
    }
  }
  assert.equal(f.calls.matrix, 1);
  choices(await f.say('改到周日8到10点，B6不要了', askDate));
  const result = params(await f.choose('晚上'), 'book');
  assert.deepEqual(result.courts, ['B7', 'B4']);
  assert.equal(result.date, sunday);
});

test('早晚待选前后允许插问、排除和手答，不退回周六或外发旧值', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  const before = choices(await f.say(moveText, movePatch));
  assert.equal((await f.say('你能做什么', {})).action, 'text');
  assert.equal((await f.say('只查任务', async () => tool({}, 'listTasks'))).action, 'tasks');
  const after = choices(await f.say('不要 B6', askAction));
  assert.equal(f.calls.matrix, 1);
  assert.equal(f.calls.quote, 0);
  for (const request of f.requests.slice(1)) {
    assert.doesNotMatch(request.messages[0].content, /400|B6|B4|20:00|08:00|choiceId/);
    assert.ok(!JSON.stringify(request).includes(before[0].choiceId));
  }
  expired(await f.choose(before[0].text, before[0].choiceId));
  assert.notEqual(before[0].choiceId, after[0].choiceId);
  assert.deepEqual(params(await f.choose('晚上'), 'book'), {
    date: sunday, window: pm, courts: ['B7','B4'], courtsNeeded: 2, maxPrice: 400,
  });
  assert.deepEqual(f.dates, [saturday.date, sunday]);
});

test('首轮和已有草稿待澄清时连续减价只写当前方案，点选前不查场', async () => {
  for (const fresh of [true, false]) {
    const f = fixture();
    if (!fresh) await f.say(openText, openPlan);
    const initial = choices(fresh
      ? await f.say(openText.replace('14到16点','8到10点'), { ...openPlan, window: am })
      : await f.say(moveText, askAction));
    const change = choices(await f.say('预算减50', { ...modify, maxPrice: 50 }));
    const latest = choices(await f.say('原价上限下调20元', askAction));
    for (const option of [...initial,...change]) expired(await f.choose(option.text, option.choiceId));
    const selected = latest[1];
    expired(await f.choose(selected.text + '，别订了', selected.choiceId));
    expired(await f.choose(latest[0].text, selected.choiceId));
    expired(await f.choose(selected.text, selected.choiceId, id + '_other'));
    assert.equal(f.calls.matrix, fresh ? 0 : 1);
    const [result, replay] = await Promise.all([f.choose(selected.text, selected.choiceId), f.choose(selected.text, selected.choiceId)]);
    assert.deepEqual(params(result,'preview'), { ...saturday, date: fresh ? saturday.date : sunday, window: pm, maxPrice: 330 });
    expired(replay);
    assert.equal(f.calls.matrix, fresh ? 1 : 2);
  }
});

test('改期后负数连续减价，旧按钮失效，点晚上按 330 元上限试算', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  const [first] = choices(await f.say(moveText, { ...movePatch, window: am }));
  const [second] = choices(await f.say('预算减50', { ...modify, maxPrice: -50 }));
  const [, evening] = choices(await f.say('原价上限再减20元', { ...modify, maxPrice: -20 }));
  for (const o of [first, second]) expired(await f.choose(o.text, o.choiceId));
  assert.equal(f.calls.matrix, 1);
  assert.deepEqual(params(await f.choose(evening.text, evening.choiceId), 'preview'),
    { ...saturday, date: sunday, window: pm, maxPrice: 330 });
  assert.deepEqual(f.dates, [saturday.date, sunday]);
  assert.equal(f.requests.length, 4);
});

test('调价未核准时，旧选项和手答均不能按旧预算查场，重新给上限后保留改期和排除', async () => {
  for (const [text, output] of [
    ['预算减50', { ...modify, maxPrice: -51 }],
    ['原价上限改成350元', { ...modify, maxPrice: 390 }],
    ['预算减500', askDate],
  ] as const) {
    const f = fixture();
    await f.say(openText, openPlan);
    choices(await f.say(moveText, movePatch));
    const old = choices(await f.say('不要B6', askDate));
    const refused = await f.say(text, output);
    assert.ok(refused.action === 'ask' && !refused.options);
    for (const o of old) expired(await f.choose(o.text, o.choiceId));
    const manual = await f.choose('晚上');
    assert.ok(manual.action === 'ask' && /原价上限/.test(manual.text));
    assert.equal(f.calls.matrix, 1);
    const corrected = await f.say('原价上限350元', askDate);
    assert.deepEqual(params(corrected, 'preview'), {
      date: sunday, window: pm, courts: ['B7', 'B4'], courtsNeeded: 2, maxPrice: 350,
    });
    assert.equal(f.calls.matrix, 2);
  }
});

test('未核准的预算不会被改时段或取消旧时段绕过，补上限后按最后一次改口试算', async () => {
  for (const cancel of [true, false]) {
    const f = fixture();
    await f.say(openText, openPlan);
    choices(await f.say(moveText, movePatch));
    await f.say('预算减50', { ...modify, maxPrice: -51 });
    if (cancel) await f.say('8到10点都不要了', modify);
    else await f.choose('晚上');
    const next = await f.say('改成下午4到6点', { ...modify, window: ['16:00', '18:00'] });
    assert.ok(next.action === 'ask' && /原价上限/.test(next.text) && !next.options);
    assert.equal(f.calls.matrix, 1);
    const result = params(await f.say('原价上限350元', { ...supplement, maxPrice: 350 }), 'preview');
    assert.deepEqual(result, { ...saturday, date: sunday, window: ['16:00', '18:00'], maxPrice: 350 });
  }
});

test('手动改价失败也会阻止旧按钮，成功重填后只使用最新上限', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  const [old] = choices(await f.say(moveText, movePatch));
  await assert.rejects(f.assistant.editMaxPrice(id, DEFAULT_CONFIG, 500.01), /上限/);
  expired(await f.choose(old.text, old.choiceId));
  assert.equal(f.calls.matrix, 1);
  await f.assistant.editMaxPrice(id, DEFAULT_CONFIG, 350);
  const [, evening] = choices(await f.say('改到周日', askDate));
  assert.equal(f.calls.matrix, 1, '手动改价不能回到改口前的时段');
  assert.deepEqual(params(await f.choose(evening.text, evening.choiceId), 'preview'), {
    ...saturday, date: sunday, window: pm, maxPrice: 350,
  });
});

test('同时改价和改期但新时段已开始，不能恢复旧选项和较高的旧上限', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  const [old] = choices(await f.say(moveText, movePatch));
  const rejected = await f.say('改到今天上午8到10点，原价上限350元', {
    ...modify, date: '2026-12-27', window: am, maxPrice: 350,
  });
  assert.ok(rejected.action === 'ask' && /已开始/.test(rejected.text));
  expired(await f.choose(old.text, old.choiceId));
  const later = await f.choose('晚上');
  assert.ok(later.action === 'ask' && /原价上限/.test(later.text));
  assert.equal(f.calls.matrix, 1);
});

test('待选时调价遇模型故障或非法参数也作废旧按钮，主动停止仍保留原批次', async () => {
  for (const fail of [async () => new Response(null, { status: 503 }), async () => tool({ ...modify, confirm: true })]) {
    const f = fixture();
    const [old] = choices(await f.say(openText.replace('14到16点', '8到10点'), { ...openPlan, window: pm }));
    await assert.rejects(f.say('预算减50', fail), /不可用|未能识别/);
    expired(await f.choose(old.text, old.choiceId));
    assert.equal(f.calls.matrix, 0);
    const [next] = choices(await f.say('原价上限350元', { ...modify, maxPrice: 350 }));
    assert.equal(params(await f.choose(next.text, next.choiceId), 'preview').maxPrice, 350);
  }
  const f = fixture();
  await f.say(openText, openPlan);
  const [old] = choices(await f.say(moveText, movePatch));
  const stop = new AbortController();
  await assert.rejects(f.say('预算减50', async () => {
    stop.abort();
    return tool({ ...modify, maxPrice: -50 });
  }, id, stop.signal), { name: 'AbortError' });
  assert.equal(params(await f.choose(old.text, old.choiceId), 'book').maxPrice, 400);
});
test('换时段、手改价、换馆和过期作废旧选项，原批次不能改新稿', async () => {
  let clock = now;
  const f = fixture(() => clock);
  await f.say(openText, openPlan);
  const [first] = choices(await f.say(moveText, movePatch));
  const changed = params(await f.say('算了改成周五下午2到4点', { ...modify, date: '2027-01-01', window: plan.window }), 'book');
  assert.equal(changed.date,'2027-01-01');
  expired(await f.choose(first.text, first.choiceId));
  const [manual] = choices(await f.say(moveText, movePatch));
  await f.assistant.editMaxPrice(id, DEFAULT_CONFIG, 350);
  expired(await f.choose(manual.text, manual.choiceId));
  choices(await f.say('改到周六', { ...modify, date: saturday.date }));
  assert.deepEqual(params(await f.choose('晚上'), 'preview'), { ...saturday, window: pm, maxPrice: 350 });
  const [venue] = choices(await f.say(moveText, movePatch));
  expired(await f.choose(venue.text, venue.choiceId, id, 8123));
  expired(await f.choose(venue.text, venue.choiceId));
  const [timeout] = choices(await f.say(openText.replace('14到16点','8到10点'), { ...openPlan, window: am }));
  clock += 30 * 60_000;
  expired(await f.choose(timeout.text, timeout.choiceId));
  assert.equal(f.calls.matrix, 3);
});

test('跨午夜不重算明天，取消一轮独立补充后仍能选择原时段', async () => {
  let clock = Date.parse('2026-12-28T23:59:00+08:00');
  const f = fixture(() => clock);
  const [option] = choices(await f.say('明天8到10点，按B7、B6、B4要两块，原价上限400元，帮我订场',
    { ...openPlan, date: '2026-12-29', window: pm }));
  const abort = new AbortController();
  await assert.rejects(f.say('不要B6', async () => {
    abort.abort();
    return tool({ ...modify, excludeCourts: ['B6'] });
  }, id, abort.signal), { name: 'AbortError' });
  clock += 120_000;
  const selected = params(await f.choose(option.text, option.choiceId), 'book');
  assert.deepEqual(selected, { ...saturday, date: '2026-12-29', window: am, maxPrice: 400 });
});

test('待选期间暂停收紧基准，旧动作及间隔不能从待定差量复活', async () => {
  const f = fixture();
  f.stock.free = ['B7'];
  params(await f.say(branchRequest, conditional), 'watch');
  const [before] = choices(await f.say(moveText, movePatch));
  assert.equal((await f.say('间隔改为15秒', {})).action, 'ask');
  assert.equal((await f.say('先别订了', explain)).action, 'ask');
  expired(await f.choose(before.text, before.choiceId));
  f.stock.free = plan.courts;
  assert.equal(params(await f.choose('20:00–22:00'), 'preview').date, sunday);
  assert.equal(f.calls.matrix, 2);
});

test('明确的多时段、错误修饰、非法日期、疑问、否定和越权参数不能触发早晚按钮', async () => {
  const f = await awaitingWindow();
  for (const text of ['8到10或14到16','08:00–10:00 或 20:00–22:00','8到10点，8到10点',
    '下午8到10点','8点半到10点半','改到周六和周日8到10点','改到2月30日8到10点','不要改到8到10点',
    '8到10点？','8点到10点可以吗','假设8到10点','8到10点，换个馆','8到10点之间打两小时']) {
    const reply = await f.say(text, askDate);
    assert.ok(reply.action === 'ask' && !Object.hasOwn(reply, 'options'), text);
  }
  await assert.rejects(f.say('8到10点', async () => tool({ field:'window', confirm:true },'ask')), /未能识别/);
  assert.equal(f.calls.matrix,0);
  const [amOption] = choices(await f.say('8到10点', askDate));
  assert.deepEqual(params(await f.choose('上午'), 'book').window, am);
  expired(await f.choose(amOption.text, amOption.choiceId));
});

test('无会话或旧助手收到 choice 拒绝，不降级为普通打字', async () => {
  for (const version of ['legacy', 'plan'] as const) {
    const app = createBookingAssistant(version);
    const unexpected = () => assert.fail('不调用模型或场馆');
    await assert.rejects(app.reply(version === 'legacy' ? id : undefined, unexpected, DEFAULT_CONFIG,
      [{ role:'user', content:'20:00–22:00' }], { choice:'choice:1', reads:{ matrix:unexpected,quote:unexpected } }), /选项/);
  }
});

test('只查任务即使选了订场工具也不撤下旧方案，暂停不因另一项调价有歧义而失效', async () => {
  const f = fixture();
  await f.say(start, plan);
  for (const output of [askAction, explain, { ...modify, mode: 'preview' }]) {
    assert.deepEqual(await f.say('只查任务', output), { action: 'tasks' });
  }
  assert.equal(f.calls.matrix, 1);
  params(await f.say('改到周日', { ...modify, date: sunday }), 'book');
  assert.equal((await f.say('先别订了，预算加50', askAction)).action, 'ask');
  assert.equal(params(await f.say('改到周六', { ...modify, date: saturday.date }), 'preview').maxPrice, 460);
});

test('相对金额说成块钱、混合上限或只给增量时不写成绝对金额', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  for (const text of ['预算加50块钱', '多50块钱', '先减50块钱，其他不变', '卡价上调50块钱',
    '原价多50块', '预算加¥50', '预算加 5 0', '原价加大约50元', '预算多给50']) {
    assert.equal((await f.say(text, { ...modify, maxPrice: 50 })).action, 'ask', text);
  }
  assert.equal(params(await f.say('预算多50', { ...modify, maxPrice: 50 }), 'book').maxPrice, 450);
  assert.equal(params(await f.say('原价减少20元', { ...modify, maxPrice: 20 }), 'book').maxPrice, 430);
  assert.equal(params(await f.say('原价提高到450', { ...modify, maxPrice: 450 }), 'book').maxPrice, 450);
});

test('仅有明确的完整新时段才能覆盖待定时间，模型漏动作不使用旧订场或旧捡漏', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  choices(await f.say(moveText, movePatch));
  assert.equal((await f.say('推迟一小时', askDate)).action, 'ask');
  assert.equal((await f.say('不要改成下午两点到四点', { ...modify, window: plan.window })).action, 'ask');
  assert.equal(f.calls.matrix, 1);
  const updated = params(await f.say('算了改成周五下午2到4点', askDate), 'book');
  assert.equal(updated.date, '2027-01-01');
  assert.deepEqual(updated.window, plan.window);
  assert.equal((await f.say('改为周日蹲场', { ...modify, date: sunday })).action, 'ask');
  assert.equal((await f.say('改为周日盯场', { ...modify, date: sunday })).action, 'ask');
  const g = fixture();
  await g.say(openText.replace('帮我订场', '直接捡漏'), { ...openPlan, bookText: undefined, mode: 'watch', watchText: '直接捡漏' });
  assert.equal((await g.say('改预约周日', { ...modify, date: sunday })).action, 'ask');
});

test('当天上午过期不选成晚上，手动换馆失败后旧按钮也无法复用', async () => {
  const f = fixture();
  const pair = choices(await f.say('今天8到10点，按B7、B6要两块，原价上限460元，帮我订场',
    { ...plan, date:'2026-12-27', window: pm }));
  const past = await f.choose(pair[0].text, pair[0].choiceId);
  assert.ok(past.action === 'ask' && /已开始/.test(past.text));
  assert.equal(f.calls.matrix, 0);
  await assert.rejects(f.assistant.reply(id, settings, { ...DEFAULT_CONFIG, stadiumId: 8123 }, [{ role: 'user', content: '查看任务' }], {
    reads: { matrix: async () => [], quote: async () => null }, send: async () => new Response(null, { status: 503 }),
  }), /不可用/);
  expired(await f.choose(pair[1].text, pair[1].choiceId));
  assert.equal(f.calls.matrix, 0);
});

const tooFew = (court: string) => `你要 2 块场，候选只剩 1 块（${court}）。请补充场号，或说明要改成几块。`;

test('澄清中排除后不足两块或已无候选，不用旧名单查场也不自动减少需求', async () => {
  for (const excluded of [['B6'], ['B7', 'B6']]) {
    const f = fixture();
    await f.say(start, plan);
    const [stale] = choices(await f.say(moveText, movePatch));
    const [latest] = choices(await f.say('排除' + excluded.join('、'), { ...modify, excludeCourts: excluded }));
    expired(await f.choose(stale.text, stale.choiceId));
    assert.deepEqual(await f.choose(latest.text, latest.choiceId), {
      action: 'ask', text: excluded.length === 1 ? tooFew('B7') : questions.courts,
    });
    assert.equal(f.calls.matrix, 1);
    const completed = params(await f.say('改成B4、B3', { ...supplement, courts: ['B4','B3'] }), 'book');
    assert.deepEqual(completed, { date: sunday, window: am, courts: ['B4','B3'], courtsNeeded: 2, maxPrice: 460 });
  }
});

test('澄清中撤销习惯后补答不再使用旧默认名单', async () => {
  const f = fixture();
  await f.say('后天按老规矩，帮我订场', { operation: 'new', date: plan.date, usePreferences: true, mode: 'book', bookText: '帮我订场' });
  choices(await f.say(moveText, movePatch));
  choices(await f.say('不按老规矩了', { ...modify, usePreferences:false }));
  assert.deepEqual(await f.choose('晚上'), { action: 'ask', text: questions.courts });
  assert.equal(f.calls.matrix, 1);
});

test('排除场地不是撤销预约，重复原动作时也只排除本次点名场号', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  const result = params(await f.say('不要订 B6', { operation: 'supplement', mode: 'book', excludeCourts: ['B6'] }), 'book');
  assert.deepEqual(result.courts, ['B7', 'B4']);
});

test('周日当天已有方案，单独补周日早晚时段沿用下周日，显式两个日期不能替用户选', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  const conflict = await f.say('改到今天和下周日8到10点', askDate);
  assert.ok(conflict.action === 'ask' && !Object.hasOwn(conflict,'options'));
  choices(await f.say('周日8到10点', movePatch));
  assert.equal(params(await f.choose('晚上'), 'book').date, sunday);
});

test('全局暂停撤回旧选项，模型故障或非法返回只保留用户的暂停', async () => {
  for (const failure of ['正常', '服务异常', '非法参数']) {
    const f = fixture();
    await f.say(openText, openPlan);
    const [, old] = choices(await f.say(moveText, movePatch));
    if (failure === '正常') {
      assert.equal((await f.say('所有操作先暂停', { ...modify, mode: 'preview' })).action, 'ask');
    } else if (failure === '服务异常') {
      await assert.rejects(f.say('先别订了', async () => new Response(null, { status: 503 })), /不可用/);
    } else {
      await assert.rejects(f.say('先别订了，原价上限改成300元', { ...modify, maxPrice: 300, confirm: true }), /未能识别/);
    }
    assert.equal(f.requests.length, 3);
    expired(await f.choose(old.text, old.choiceId));
    const answer = await f.choose('晚上');
    if (failure === '非法参数') {
      assert.ok(answer.action === 'ask' && /原价上限/.test(answer.text));
      assert.equal(f.calls.matrix, 1);
      assert.deepEqual(params(await f.say('原价上限300元', askDate), 'preview'), { ...saturday, date: sunday, window: pm, maxPrice: 300 });
    } else assert.deepEqual(params(answer, 'preview'), { ...saturday, date: sunday, window: pm, maxPrice: 400 });
  }
});

test('早晚待选时单纯暂停统一撤卡，不多问日期，不吞只查条件或缺项', async () => {
  for (const output of [askDate, { ...modify, mode: 'preview' }, async () => tool({}, 'listTasks')]) {
    const f = fixture();
    await f.say(openText, openPlan);
    const [old] = choices(await f.say(moveText, movePatch));
    const paused = await f.say('先别订了', output);
    assert.deepEqual(paused, { action: 'ask', text: '上一份方案已撤下，未提交。' });
    expired(await f.choose(old.text, old.choiceId));
    assert.equal(f.calls.matrix, 1);
    assert.equal(params(await f.choose('晚上'), 'preview').date, sunday);
  }
  const f = await awaitingWindow();
  assert.deepEqual(await f.say('先别订了', { ...supplement, mode: 'preview' }), { action: 'ask', text: questions.window });
  assert.equal(params(await f.say(afternoon, askDate), 'preview').maxPrice, 500);
  const g = fixture();
  await g.say(openText, openPlan);
  assert.equal(params(await g.say('只查周日余场', { ...modify, date: sunday }), 'preview').date, sunday);
});

test('主动中止不改动作或选项，查询失败仍保留已核实的只查和降价', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  const [old] = choices(await f.say(moveText, movePatch));
  const stop = new AbortController();
  await assert.rejects(f.say('先别订了', async () => {
    stop.abort();
    return new Response(null, { status: 503 });
  }, id, stop.signal), { name: 'AbortError' });
  assert.equal(params(await f.choose(old.text, old.choiceId), 'book').date, sunday);
  await assert.rejects(f.assistant.reply(id, settings, DEFAULT_CONFIG, [{ role: 'user', content: '先别订了，原价上限改成300元' }], {
    send: async () => tool({ ...modify, maxPrice: 300, mode: 'preview' }),
    reads: { matrix: async () => { throw new Error('offline'); }, quote: async () => null },
  }), /未能确认完整场次/);
  assert.equal(params(await f.say('改到周六', { ...modify, date: saturday.date }), 'preview').maxPrice, 300);
});

test('不够就别再挂只撤销捡漏，不能改间隔复活，够场后仍能订', async () => {
  for (const output of [askAction, { ...modify, mode: 'conditional', ifInsufficient: 'preview' }]) {
    const f = fixture();
    f.stock.free = ['B7'];
    params(await f.say(branchRequest, conditional), 'watch');
    const stopped = await f.say('不够就别再挂任务了', output);
    assert.ok(stopped.action === 'ask' || stopped.action === 'preview');
    assert.equal((await f.say('间隔改成15秒', {})).action, 'ask');
    params(await f.say('改到周日', { ...modify, date: sunday }), 'preview');
    f.stock.free = plan.courts;
    params(await f.say('改到周六', { ...modify, date: saturday.date }), 'book');
  }
});

test('普通草稿排除后保留剩余名单和原块数，改期不恢复，明确降为一块才出卡', async () => {
  for (const extra of [{}, { courtsNeeded: 1 }]) {
    const f = fixture();
    await f.say(start, plan);
    const missing = { action: 'ask', text: tooFew('B6') };
    assert.deepEqual(await f.say('排除B7', { ...modify, excludeCourts: ['B7'], ...extra }), missing);
    assert.deepEqual(await f.say('改到周日', { ...modify, date: sunday }), missing);
    assert.equal(f.calls.matrix, 1);
    const result = params(await f.say('改成一块', { ...modify, courtsNeeded: 1 }), 'book');
    assert.deepEqual(result, { date: sunday, window: plan.window, courts: ['B6'], courtsNeeded: 1, maxPrice: 460 });
  }
});

test('选完时段后缺块数，裸数字或明确的一块只需补答一次', async () => {
  for (const [text, output] of [['1', { ...supplement, courtsNeeded: 1 }], ['一块', askAction], ['1', askDate]] as const) {
    const f = fixture();
    await f.say(start, plan);
    choices(await f.say(moveText, movePatch));
    const [, latest] = choices(await f.say('排除B7', { ...modify, excludeCourts: ['B7'] }));
    assert.deepEqual(await f.choose(latest.text, latest.choiceId), { action: 'ask', text: tooFew('B6') });
    const result = params(await f.say(text, output), 'book');
    assert.deepEqual(result, { date: sunday, window: pm, courts: ['B6'], courtsNeeded: 1, maxPrice: 460 });
    assert.doesNotMatch(f.requests.at(-1).messages[0].content, /已确定：[^）]*块数/);
    assert.equal(f.calls.matrix, 2);
  }
});

test('早晚补答同时排除场号，保留改期和新上限，模型不得换时段或换排除项', async () => {
  for (const output of [askAction, { ...modify, window: pm, excludeCourts: ['B7'] }, { ...supplement, excludeCourts: ['B7'] }]) {
    const f = fixture();
    await f.say(openText, openPlan);
    choices(await f.say(moveText, movePatch));
    const [old] = choices(await f.say('预算加20', askAction));
    const completed = params(await f.say('晚上，排除B7', output), 'book');
    assert.deepEqual(completed, { date: sunday, window: pm, courts: ['B6','B4'], courtsNeeded: 2, maxPrice: 420 });
    expired(await f.choose(old.text, old.choiceId));
  }
  const f = fixture();
  await f.say(openText, openPlan);
  choices(await f.say(moveText, movePatch));
  for (const patch of [{ window: am }, { window: pm, excludeCourts: ['B6'] }]) {
    assert.equal((await f.say('晚上，排除B7', { ...modify, ...patch })).action, 'ask');
  }
  assert.equal(f.calls.matrix, 1);
});

test('明确取消正在追问的时段后不重发旧选项，不回退日期或旧时段', async () => {
  for (const output of [modify, askDate]) {
    const f = fixture();
    await f.say(openText, openPlan);
    const [, old] = choices(await f.say(moveText, movePatch));
    const missing = { action: 'ask', text: questions.window };
    assert.deepEqual(await f.say('8到10点都不要了', output), missing);
    expired(await f.choose(old.text, old.choiceId));
    assert.deepEqual(await f.say('预算加20', askAction), missing);
    assert.equal(f.calls.matrix, 1);
    const result = params(await f.say('下午4到6点', askAction), 'book');
    assert.deepEqual(result, { ...saturday, date: sunday, window: ['16:00','18:00'], maxPrice: 420 });
  }
});

test('相对调价以块为单位时不把增量当成绝对上限，也不污染下一次调价', async () => {
  const f = fixture();
  await f.say(start, plan);
  for (const text of ['预算减去400块', '预算调低400块', '原价调高400块钱', '预算降价400块', '原价下浮400块']) {
    assert.equal((await f.say(text, { ...modify, maxPrice: 400 })).action, 'ask', text);
  }
  assert.equal(f.calls.matrix, 1);
  assert.equal(params(await f.say('预算加20', askAction), 'book').maxPrice, 480);
});

test('同句已有原价上限时，少1块是捡漏缺口，加1块是增加场地数量', async () => {
  const f = fixture();
  f.stock.free = ['B7'];
  const text = start.replace('460', '400').replace(plan.bookText, '够就订，少1块就捡漏');
  const watched = params(await f.say(text, { ...conditional, maxPrice: 400, watchText: '少1块就捡漏' }), 'watch');
  assert.equal(watched.maxPrice, 400);
  assert.equal(watched.courtsNeeded, 2);
  const g = fixture();
  await g.say(openText, openPlan);
  const more = params(await g.say('原价上限400元，加1块', { ...modify, maxPrice: 400, courtsNeeded: 3 }), 'preview');
  assert.equal(more.courtsNeeded, 3);
  assert.equal(more.maxPrice, 400);
});

test('换馆的首条消息校验失败也作废原馆草稿和选项', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  const [old] = choices(await f.say(moveText, movePatch));
  await assert.rejects(f.choose('字'.repeat(801), undefined, id, 8123), /800/);
  expired(await f.choose(old.text, old.choiceId));
  assert.equal((await f.say('改到周日', { ...modify, date: sunday })).action, 'ask');
  assert.equal(f.calls.matrix, 1);
});

test('换馆后中止新馆请求，旧馆选项不能复活，也不保留新馆输出', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  const [old] = choices(await f.say(moveText, movePatch));
  const stop = new AbortController();
  await assert.rejects(f.assistant.reply(id, settings, { ...DEFAULT_CONFIG, stadiumId: 8123 }, [{ role: 'user', content: openText }], {
    signal: stop.signal, send: async () => { stop.abort(); return tool(openPlan); },
    reads: { matrix: async () => assert.fail('停止后不查场'), quote: async () => null },
  }), { name: 'AbortError' });
  expired(await f.choose(old.text, old.choiceId));
  assert.equal((await f.say('改到周日', { ...modify, date: sunday })).action, 'ask');
  assert.equal(f.calls.matrix, 1);
});

test('无效点选不延长早晚澄清期', async () => {
  let clock = now;
  const f = fixture(() => clock);
  await f.say(openText, openPlan);
  const [morning, night] = choices(await f.say(moveText, movePatch));
  clock += 29 * 60_000;
  expired(await f.choose(morning.text, night.choiceId));
  clock += 60_000;
  expired(await f.choose(night.text, night.choiceId));
  assert.equal(f.calls.matrix, 1);
});

test('只查任务列表不撤卡，场号前后否定只排除对应场地', async () => {
  for (const output of [askAction, { ...modify, mode: 'preview' }, async () => tool({}, 'listTasks')]) {
    const f = fixture();
    await f.say(openText, openPlan);
    for (const text of ['只查任务列表', '只看看任务']) assert.deepEqual(await f.say(text, output), { action: 'tasks' });
    params(await f.say('改到周日', { ...modify, date: sunday }), 'book');
  }
  for (const text of ['B6不订', '别订B6']) {
    for (const output of [askAction, { ...modify, excludeCourts: ['B6'] }, { ...modify, mode: 'preview', excludeCourts: ['B6'] }]) {
      const f = fixture();
      await f.say(openText, openPlan);
      assert.deepEqual(params(await f.say(text, output), 'book').courts, ['B7','B4']);
      assert.deepEqual(params(await f.say('改到周日', { ...modify, date: sunday }), 'book').courts, ['B7','B4']);
    }
  }
});

test('按习惯排除后不够时保留周末时段、日期、排除和原块数，补场后不重读偏好', async () => {
  const f = fixture();
  const first = await f.say('周六按老规矩，排除B7、B6，帮我订场', {
    operation: 'new', date: saturday.date, mode: 'book', bookText: '帮我订场', usePreferences: true, excludeCourts: ['B7','B6'],
  });
  assert.deepEqual(first, { action: 'ask', text: tooFew('B4') });
  assert.equal(f.calls.matrix, 0);
  assert.equal((await f.say('改到周日', { ...modify, date: sunday })).action, 'ask');
  assert.deepEqual(params(await f.say('加上B3', { ...supplement, courts: ['B3'] }), 'book'), {
    date: sunday, window: ['16:00', '18:00'], courts: ['B4', 'B3'], courtsNeeded: 2,
  });
  assert.deepEqual(f.calls, { preferences: 1, matrix: 1, quote: 0 });
});

test('本地查看当前条件、最近改动和清空本次需求不经过模型，插问不覆盖改口', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  choices(await f.say(moveText, movePatch));
  const [before] = choices(await f.say('B6不要了，预算减50', { ...modify, maxPrice: 50, excludeCourts: ['B6'] }));
  const info = await f.choose('现在记住了哪些条件？');
  assert.ok(info.action === 'text');
  assert.match(info.text, /2027-01-03.*时段待确认.*B7.*B4.*2 块.*350/);
  assert.doesNotMatch(info.text, /2027-01-02|400|14:00/);
  await f.choose('你能做什么');
  const changed = await f.choose('刚才改了什么？');
  assert.ok(changed.action === 'text');
  assert.match(changed.text, /B6/);
  assert.match(changed.text, /350/);
  assert.equal(f.calls.matrix, 1);
  assert.equal((await f.choose('清空这次订场条件')).action, 'ask');
  expired(await f.choose(before.text, before.choiceId));
  const empty = await f.choose('当前条件是什么？');
  assert.ok(empty.action === 'text' && /没有/.test(empty.text));
  assert.equal(f.calls.matrix, 1);
  assert.equal(f.requests.length, 3);
});

test('同句排除和减价遇模型误追问时保留两项，伪造的改动和授权不能进入会话', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  choices(await f.say(moveText, movePatch));
  choices(await f.say('B6不要了，预算减50', askDate));
  const after = params(await f.choose('晚上'), 'preview');
  assert.deepEqual(after, { date: sunday, window: pm, courts: ['B7','B4'], courtsNeeded: 2, maxPrice: 350 });
  await assert.rejects(f.say('原价上限减20', { ...modify, maxPrice: 330, confirm: true }), /未能识别/);
  const changed = await f.choose('现在记住了哪些条件？');
  assert.ok(changed.action === 'text');
  assert.doesNotMatch(changed.text, /330/);
});

test('手动清空原价后没有相对调价基准，不能用报价、配置或旧金额补回', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  await f.assistant.editMaxPrice(id, DEFAULT_CONFIG, null);
  const adjustment = await f.say('预算减50', { ...modify, maxPrice: 50 });
  assert.ok(adjustment.action === 'ask' && /上限/.test(adjustment.text));
  assert.equal(f.calls.matrix, 1);
  const next = params(await f.say('改到周日', { ...modify, date: sunday }), 'book');
  assert.equal(next.maxPrice, undefined);
});

test('用户明确排除的场地在模型出错时仍然排除，不采用模型伪造扩围或恢复旧命中', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  await assert.rejects(f.say('不要B6', async () => new Response(null, { status: 503 })), /不可用/);
  const retry = params(await f.choose('再查一下'), 'preview');
  assert.deepEqual(retry.courts, ['B7', 'B4']);
  assert.equal(retry.courtsNeeded, 2);
  assert.equal((await f.say('改到周日', { ...modify, date: sunday, courts: ['B4','B3'] })).action, 'ask');
  assert.deepEqual(params(await f.choose('重新试算'), 'preview').courts, ['B7', 'B4']);
});

test('修改日期后报价失败会保留新的原价、卡价筛选和排除，重查重新取价', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  await assert.rejects(f.assistant.reply(id, settings, DEFAULT_CONFIG, [{
    role: 'user', content: '改到周日，排除B6，整单卡价低于350元，原价上限410元',
  }], {
    send: async () => tool({ ...modify, date: sunday, maxPrice: 410, excludeCourts: ['B6'], cardMaxYuan: 350, cardStrict: true }),
    reads: { matrix: async () => ['B7','B4'].map(name => ({ name, capacity: 1, rowList: [14,15].map(h => ({
      startTime: h + ':00', endTime: h + 1 + ':00', inventory: 1, inSell: 'AVALIABLE_FOR_SALE', price: 10000,
      originPrice: 10000, mergedCells: 1, commodityId: 'sku', pieceId: h, reserveId: name + h, lock: false, overdue: false, curUserOrder: null,
    })) })), quote: async () => { throw new Error('private-quote'); } },
  }), /未能确认完整场次/);
  const retry = params(await f.choose('重新试算'), 'preview');
  assert.deepEqual(retry, { date: sunday, window: plan.window, courts: ['B7','B4'], courtsNeeded: 2, maxPrice: 410 });
  assert.equal(f.calls.quote, 1);
});

test('刷新只恢复本账号当前条件，不提供旧报价或可提交卡，读取不延长三十分钟有效期', async () => {
  let clock = now;
  const f = fixture(() => clock);
  const scope = { key: 'scope-a', active: () => true, canRestore: true };
  const reads = { matrix: async () => [], quote: async () => null };
  const startTask = () => f.assistant.reply(id, settings, DEFAULT_CONFIG,
    [{ role: 'user', content: openText.replace('帮我订场', '捡漏') }], {
      scope, reads, send: async () => tool({ ...openPlan, mode: 'watch', bookText: undefined, watchText: '捡漏' }),
    });
  const result = await startTask();
  assert.ok('params' in result && result.revision);
  const restored = await f.assistant.restore(id, DEFAULT_CONFIG, scope);
  assert.ok(restored && /B7.*B6.*B4.*400/.test(restored.summary));
  assert.doesNotMatch(JSON.stringify(restored), /scope-a|inventory|params|revision|confirm|cardPay/);
  clock += 29 * 60_000;
  assert.ok(await f.assistant.restore(id, DEFAULT_CONFIG, scope));
  clock += 60_000;
  assert.equal(await f.assistant.restore(id, DEFAULT_CONFIG, scope), undefined);
  await startTask();
  assert.equal(await f.assistant.restore(id, DEFAULT_CONFIG, { ...scope, key: 'scope-b' }), undefined);
  assert.equal(await f.assistant.restore(id, DEFAULT_CONFIG, scope), undefined);
  await startTask();
  assert.equal(await f.assistant.restore(id, DEFAULT_CONFIG, { ...scope, canRestore: false }), undefined);
});

test('身份变化后迟到的结果和旧选择都不能读写新会话', async () => {
  const f = fixture();
  let active = true;
  const scope = { key: 'scope-a', active: () => active, canRestore: true };
  const result = await f.assistant.reply(id, settings, DEFAULT_CONFIG, [{ role: 'user', content: openText }], {
    scope, reads: { matrix: async () => { active = false; return []; }, quote: async () => null },
    send: async () => tool(openPlan),
  });
  assert.ok(result.action === 'ask' && /失效/.test(result.text));
  active = true;
  assert.equal(await f.assistant.restore(id, DEFAULT_CONFIG, scope), undefined);
});

test('追问摘要只交给页面，清空后不再恢复；待选期间手改上限也保留改期并重新确认早晚', async () => {
  const f = fixture();
  const scope = { key: 'scope-a', active: () => true, canRestore: true };
  const say = (content: string, output?: object) => f.assistant.reply(id, settings, DEFAULT_CONFIG,
    [{ role: 'user', content }], {
      scope, reads: { matrix: async () => assert.fail(), quote: async () => assert.fail() },
      send: async (_, init) => {
        assert.doesNotMatch(String(init?.body), /scope-a|本次条件|时段待确认/);
        return tool(output ?? assert.fail());
      },
    });
  const asked = await say(openText.replace('14到16点','8到10点'), { ...openPlan, window: am });
  assert.ok(asked.action === 'ask' && asked.summary && /时段待确认.*B7.*2 块.*400/.test(asked.summary));
  const old = choices(asked);
  await f.assistant.editMaxPrice(id, DEFAULT_CONFIG, 350, scope);
  const resumed = await f.assistant.restore(id, DEFAULT_CONFIG, scope);
  assert.ok(resumed?.options && resumed.summary.includes('350'));
  assert.notEqual(old[0].choiceId, resumed.options[0].choiceId);
  await say('清空这次订场条件');
  assert.equal(await f.assistant.restore(id, DEFAULT_CONFIG, scope), undefined);
});

test('待核准期间相对调价不能从之前的原价重新起算', async () => {
  const f = fixture();
  await f.say(openText, openPlan);
  const [old] = choices(await f.say(moveText, movePatch));
  await f.say('预算减50', { ...modify, maxPrice: -51 });
  const next = await f.say('预算再减20', askDate);
  assert.ok(next.action === 'ask' && !next.options && /原价上限/.test(next.text));
  expired(await f.choose(old.text, old.choiceId));
  assert.equal(f.calls.matrix, 1);
  choices(await f.say('原价上限330元', askDate));
  assert.equal(params(await f.choose('晚上'), 'preview').maxPrice, 330);
});

test('补入新场地后本地停用习惯只保留点名场地，不再查询场馆或加载模型', async () => {
  for (const message of ['不按老规矩了', '这次不按习惯', '本次停用习惯', '这次别按我的习惯']) {
    const f = fixture();
    await f.say('周六按老规矩，排除B7、B6，帮我订场', {
      operation: 'new', date: saturday.date, mode: 'book', bookText: '帮我订场', usePreferences: true, excludeCourts: ['B7','B6'],
    });
    params(await f.say('补上B3', { ...supplement, courts: ['B3'] }), 'book');
    assert.deepEqual(await f.choose(message), { action: 'ask', text: questions.window });
    assert.equal(f.calls.preferences, 1);
    const result = await f.choose('现在记住了哪些条件？');
    assert.ok(result.action === 'text');
    assert.match(result.text, /B3.*排除 B7、B6/);
    assert.doesNotMatch(result.text, /B4|16:00|2 块|常用/);
    assert.deepEqual(await f.choose('再查一下'), { action: 'ask', text: questions.window });
    assert.equal(f.calls.matrix, 1);
  }
});

test('明确拒绝的原时段不再使用，同时排除的场号也不能恢复', async () => {
  for (const clarifying of [false, true]) {
    const f = fixture();
    await f.say(openText, openPlan);
    if (clarifying) choices(await f.say(moveText, movePatch));
    await f.say(clarifying ? '8到10点都不要了，排除B6' : '取消14到16点，排除B6', askDate);
    assert.deepEqual(await f.choose('重新试算'), { action: 'ask', text: questions.window });
    assert.equal(f.calls.matrix, 1);
    const after = params(await f.say('下午4到6点', askDate), 'preview');
    assert.deepEqual(after.courts, ['B7','B4']);
    assert.equal(after.date, clarifying ? sunday : saturday.date);
  }
});

test('用户的时段或场序不能被模型或固定定时预设重排', async () => {
  const f = fixture();
  const windows = [['16:00','18:00'],['14:00','16:00']];
  const text = '周六16到18点或14到16点，按B4、B7要一块，定时抢场';
  const proposal = { operation:'new', date: saturday.date, windows, courts: ['B4','B7'], courtsNeeded:1, mode:'release', releaseText:'定时抢场' };
  for (const proposed of [proposal, { ...proposal, windows: [...windows].reverse() }]) {
    const result = await f.say(text, proposed);
    assert.equal(result.action, 'ask');
  }
  assert.equal(f.calls.matrix, 0);
});

test('未说日期时暂不采用工作日偏好，补周末日期后仅使用周末时段', async () => {
  const f = fixture();
  await f.say('按老规矩帮我订场', { operation: 'new', mode: 'book', bookText: '帮我订场', usePreferences: true });
  const before = await f.choose('现在记住了哪些条件？');
  assert.ok(before.action === 'text');
  assert.match(before.text, /B7/);
  assert.doesNotMatch(before.text, /14:00|16:00/);
  const next = params(await f.say('周六', { ...supplement, date: saturday.date }), 'book');
  assert.deepEqual(next.window, ['16:00','18:00']);
  assert.equal(f.calls.preferences, 1);
});

test('取消一个备选时段不丢失其余时段和顺序，重查不能带回被排除时段', async () => {
  const f = fixture();
  const windows = [plan.window,['16:00','18:00']];
  const { window, ...rest } = plan;
  params(await f.say(start.replace('14 到 16 点', '14到16点或16到18点'), { ...rest, windows }), 'book');
  const answer = await f.say('取消14到16点', askDate);
  assert.ok(answer.action === 'ask' && /16:00/.test(answer.text));
  const result = params(await f.choose('再查一下'), 'preview');
  assert.deepEqual(result.window, windows[1]);
  assert.equal(result.windows, undefined);
  assert.equal(f.calls.matrix, 2);
});

test('同份需求重复按习惯、改期、排除时沿用首次快照，停用后再启用才读取新值', async () => {
  const f = fixture();
  const opening = { operation: 'new', mode: 'watch', watchText: '捡漏', date: saturday.date, usePreferences: true };
  const first = params(await f.say('周六按老规矩，排除B6，捡漏', { ...opening, excludeCourts: ['B6'] }), 'watch');
  assert.deepEqual(first.courts, ['B7','B4']);
  f.habits.current!.courts!.push('B3');
  f.habits.current!.courtsNeeded = 1;
  f.habits.current!.weekendWindow = ['20:00','22:00'];
  for (const output of [{ ...modify, usePreferences: true }, askDate]) {
    const repeated = params(await f.say('其他按老规矩', output), 'watch');
    assert.deepEqual(repeated, first);
  }
  const next = f.habits.current;
  f.habits.current = undefined;
  assert.deepEqual(params(await f.say('其他按老规矩', { ...modify, usePreferences: true }), 'watch'), first);
  const moved = params(await f.say('改到后天', { ...modify, date: plan.date }), 'watch');
  assert.deepEqual(moved.window, plan.window);
  assert.deepEqual(moved.courts, first.courts);
  assert.deepEqual(f.calls, { preferences: 1, matrix: 0, quote: 0 });
  f.habits.current = next;
  assert.deepEqual(await f.choose('这次不按老规矩'), { action: 'ask', text: questions.window });
  const updated = params(await f.say('按我的习惯', { ...supplement, usePreferences: true }), 'watch');
  assert.deepEqual(updated.courts, ['B7','B4','B3']);
  assert.equal(updated.courtsNeeded, 1);
  const other = params(await f.say('周六按老规矩，捡漏', opening, id + '_other'), 'watch');
  assert.deepEqual(other.courts, next?.courts);
  assert.deepEqual(other.window, next?.weekendWindow);
  assert.deepEqual(f.calls, { preferences: 3, matrix: 0, quote: 0 });
  for (const request of f.requests.slice(1)) assert.doesNotMatch(JSON.stringify(request.messages), /B7|B6|B4|B3|20:00|16:00/);
});

test('等待补日期时重复按习惯后仍按原快照补空项，本次点名的块数和时段优先', async () => {
  const f = fixture();
  await f.say('按老规矩帮我订场', { operation: 'new', mode: 'book', bookText: '帮我订场', usePreferences: true });
  f.habits.current = { courts: ['B3'], courtsNeeded: 1, weekendWindow: ['20:00','22:00'] };
  assert.deepEqual(await f.say('其他按老规矩', { ...supplement, usePreferences: true }), { action: 'ask', text: questions.date });
  const after = params(await f.say('周六14到16点，这次只要一块', { ...supplement, date: saturday.date, window: plan.window, courtsNeeded: 1 }), 'book');
  assert.deepEqual(after, { date: saturday.date, window: plan.window, courtsNeeded: 1, courts: saturday.courts });
  assert.deepEqual(await f.choose('这次不按习惯'), { action: 'ask', text: questions.courts });
  assert.deepEqual(params(await f.say('B4', askDate), 'book'), { ...after, courts: ['B4'] });
  assert.deepEqual(f.calls, { preferences: 1, matrix: 2, quote: 0 });
});

test('零散订场说完日期后只需补一句按老规矩，模型误追问也能补齐条件', async () => {
  const f = fixture();
  await f.say('周六帮我订场', { operation: 'new', mode: 'book', date: saturday.date, bookText: '帮我订场' });
  const after = params(await f.say('其他按我的习惯', askDate), 'book');
  assert.deepEqual(after, { date: saturday.date, window: ['16:00','18:00'], courtsNeeded: 2, courts: saturday.courts });
  assert.deepEqual(f.calls, { preferences: 1, matrix: 1, quote: 0 });
  await f.choose('本次停用习惯');
  f.habits.current = { courts: ['B3'], courtsNeeded: 1, weekendWindow: ['20:00','22:00'] };
  assert.equal((await f.say('他说按老规矩', askDate)).action, 'ask');
  assert.equal((await f.say('按老规矩吗？', askDate)).action, 'ask');
  assert.equal(f.calls.preferences, 1);
});

test('用户补答周六晚上与已有常用时段冲突，保留日期和名单只追问时段', async () => {
  const f = fixture();
  await f.say('按老规矩帮我订场', { operation: 'new', mode: 'book', bookText: '帮我订场', usePreferences: true });
  assert.deepEqual(await f.say('周六晚上', { ...supplement, date: saturday.date }), { action: 'ask', text: questions.window });
  assert.equal(f.calls.matrix, 0);
  assert.deepEqual(params(await f.say('20到22点', askDate), 'book'), {
    date: saturday.date, window: ['20:00','22:00'], courtsNeeded: 2, courts: saturday.courts,
  });
  assert.deepEqual(f.calls, { preferences: 1, matrix: 1, quote: 0 });
});

test('本次停用习惯不误伤引述、讨论和否定，追加明确条件时仍校验完整消息', async () => {
  const f = fixture();
  await f.say('后天按老规矩，帮我订场', { operation: 'new', date: plan.date, mode: 'book', bookText: '帮我订场', usePreferences: true });
  for (const text of ['别停用习惯', '这次不按习惯吗？', '他说“本次停用习惯”', '不是不按老规矩', '不要取消偏好']) {
    assert.equal((await f.say(text, { ...modify, usePreferences: false })).action, 'ask');
    const info = await f.choose('当前条件是什么？');
    assert.ok(info.action === 'text' && /B7.*2 块.*常用/.test(info.text), text);
  }
  assert.deepEqual(f.calls, { preferences: 1, matrix: 1, quote: 0 });
  const after = params(await f.say('本次停用习惯，改成周六14到16点，按B4要一块', {
    ...modify, date: saturday.date, window: plan.window, courts: ['B4'], courtsNeeded: 1, usePreferences: false,
  }), 'book');
  assert.deepEqual(after, { date: saturday.date, window: plan.window, courts: ['B4'], courtsNeeded: 1 });
  const idle = await f.choose('这次不按习惯');
  assert.ok(idle.action === 'text' && /未启用|没有启用/.test(idle.text));
  assert.deepEqual(f.calls, { preferences: 1, matrix: 2, quote: 0 });
});

test('重复按习惯时改到周日或替换场地，保留快照和用户这次点名的条件', async () => {
  const f = fixture();
  await f.say('后天按老规矩帮我订场', { operation: 'new', date: plan.date, mode: 'book', bookText: '帮我订场', usePreferences: true });
  f.habits.current = { courts: ['B3'], courtsNeeded: 1, weekendWindow: ['20:00','22:00'] };
  const moved = params(await f.say('改到周日，其他按老规矩', { ...modify, date: sunday, usePreferences: true }), 'book');
  assert.deepEqual(moved, { date: sunday, window: ['16:00','18:00'], courts: saturday.courts, courtsNeeded: 2 });
  const picked = params(await f.say('改成B4、B6，其他按老规矩', { ...modify, courts: ['B4','B6'], usePreferences: true }), 'book');
  assert.deepEqual(picked, { ...moved, courts: ['B4','B6'] });
  assert.equal(f.calls.preferences, 1);
  assert.deepEqual(await f.choose('本次停用习惯'), { action: 'ask', text: questions.window });
  const info = await f.choose('当前条件是什么？');
  assert.ok(info.action === 'text' && /B4.*B6/.test(info.text));
  assert.doesNotMatch(info.text, /B3|B7|2 块|常用/);
});

test('区域要求只在本次习惯白名单中筛选，改期不扩围，停用后不保留默认场号', async () => {
  for (const together of [false, true]) {
    const f = fixture();
    f.habits.current!.courts = ['B7','A4','B4'];
    const first = await f.say('后天按老规矩，' + (together ? '只要B区，' : '') + '捡漏', {
      operation: 'new', date: plan.date, mode: 'watch', watchText: '捡漏', usePreferences: true,
    });
    const result = params(together ? first : await f.say('只要B区', modify), 'watch');
    assert.deepEqual(result.courts, ['B7','B4']);
    assert.deepEqual(params(await f.say('改到周日', { ...modify, date: sunday }), 'watch').courts, result.courts);
    assert.deepEqual(await f.choose('本次停用习惯'), { action: 'ask', text: questions.window });
    const info = await f.choose('当前条件是什么？');
    assert.ok(info.action === 'text');
    assert.doesNotMatch(info.text, /B7|B4|A4|2 块/);
    assert.deepEqual(f.calls, { preferences: 1, matrix: 0, quote: 0 });
  }
});

test('区域无法覆盖原块数或无候选时不查场，撤销区域之外的偏好不能恢复排除项', async () => {
  for (const zone of ['A', 'V']) {
    const f = fixture();
    f.habits.current!.courts = ['B7','A4','B4'];
    await f.say('后天按老规矩，捡漏', { operation: 'new', date: plan.date, mode: 'watch', watchText: '捡漏', usePreferences: true });
    const result = await f.say('只要' + zone + '区', modify);
    assert.equal(result.action, 'ask');
    assert.equal((await f.choose('重新试算')).action, 'ask');
    assert.equal((await f.say('改到周日', { ...modify, date: sunday })).action, 'ask');
    assert.equal(f.calls.matrix, 0);
    const info = await f.choose('当前条件是什么？');
    assert.ok(info.action === 'text');
    assert.doesNotMatch(info.text, /B7|B4/);
    assert.match(info.text, /2 块/);
  }
});

test('排除偏好中的场地时接受精确剩余名单，拒绝自动补场和降块', async () => {
  const f = fixture();
  await f.say('后天按老规矩，帮我订场', { operation: 'new', date: plan.date, mode: 'book', bookText: '帮我订场', usePreferences: true });
  const next = params(await f.say('排除B6', { ...modify, courts: ['B7','B4'], excludeCourts: ['B6'] }), 'book');
  assert.deepEqual(next.courts, ['B7','B4']);
  assert.equal(next.courtsNeeded, 2);
  const after = await f.say('排除B4', { ...modify, courts: ['B7'], courtsNeeded: 1, excludeCourts: ['B4'] });
  assert.deepEqual(after, { action: 'ask', text: tooFew('B7') });
  assert.equal((await f.say('改到周日', { ...modify, date: sunday, courts: ['B7','B3'] })).action, 'ask');
  assert.deepEqual(f.calls, { preferences: 1, matrix: 2, quote: 0 });
});

test('先说大致时段、后按习惯时只使用完全吻合的时段，不能用默认值覆盖未说完的钟点', async () => {
  for (const [word, applicable] of [['上午', false], ['晚上', false], ['下午', true], ['下午四点', false]] as const) {
    const f = fixture();
    const first = await f.say('周六' + word + '帮我订场', {
      operation: 'new', mode: 'book', bookText: '帮我订场', date: saturday.date,
    });
    assert.deepEqual(first, { action: 'ask', text: questions.window });
    const next = await f.say('其他按习惯', { ...supplement, usePreferences: true });
    if (applicable) assert.deepEqual(params(next, 'book').window, ['16:00','18:00']);
    else {
      assert.deepEqual(next, { action: 'ask', text: questions.window }, word);
      assert.equal(f.calls.matrix, 0);
      const result = params(await f.say('20到22点', askDate), 'book');
      assert.deepEqual(result.courts, saturday.courts);
      assert.equal(result.date, saturday.date);
    }
    assert.deepEqual(f.calls, { preferences: 1, matrix: 1, quote: 0 });
  }
});

test('首次改期明确说按习惯才启用，假设转述不启用', async () => {
  for (const prefix of ['', '他说', '比如']) {
    const f = fixture();
    await f.say('周六帮我订场', { operation: 'new', mode: 'book', bookText: '帮我订场', date: saturday.date });
    const next = await f.say(prefix + '换到周日，其他按习惯', { ...modify, date: sunday, usePreferences: true });
    if (prefix) assert.equal(next.action, 'ask');
    else assert.deepEqual(params(next, 'book'), { date: sunday, window: ['16:00','18:00'], courts: saturday.courts, courtsNeeded: 2 });
    assert.equal(f.calls.preferences, prefix ? 0 : 1);
  }
});
