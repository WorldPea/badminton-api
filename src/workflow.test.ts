import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MatrixCourt } from './api.ts';
import { agentReply, agentSettings } from './modules/badminton/agent/index.ts';
import { questions } from './modules/badminton/agent/prompt.ts';
import { readWorkflow } from './modules/badminton/agent/workflow.ts';
import { DEFAULT_CONFIG } from './config.ts';

/** 全部使用模拟模型和虚构场次，不读本机配置，不访问网络。 */
const now = Date.parse('2026-12-22T10:30:00+08:00');
const settings = agentSettings({ baseUrl: 'https://example.test/v1/', model: 'demo', apiKey: 'test' });
const plan = { date: '2026-12-26', window: ['14:00', '16:00'], courts: ['B7', 'B4'], courtsNeeded: 2 };
const slots = '周六下午两点到四点，B7、B4 两块，';
const conditional = slots + '有两块就订，不够就捡漏';
const prepare = ['prepareBooking', 'prepareWatchTask', 'prepareReleaseTask'];

type Reply = { name: string; args: unknown } | Response | Error;
type Step = Reply | (() => Reply);
const call = (name: string, args: unknown = {}): Reply => ({ name, args });
const query = call('queryAvailableCourts', plan);
const say = (...texts: string[]) => texts.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content }));
const down = () => new Response('private-error', { status: 500 });

type World = { free?: number; price?: number; quote?: number | null | Error; maxPrice?: number; edit?: (records: MatrixCourt[]) => void };

function setup(messages: string | string[], steps: Step[], { free = 2, price = 12500, quote = 44000, maxPrice = 50000, edit }: World = {}) {
  const calls = { model: 0, matrix: 0, quote: 0 };
  const offered: string[][] = [];
  const records = ['B7', 'B6', 'B4'].map(name => ({
    name, capacity: 1, rowList: [14, 15].map(h => ({
      startTime: h + ':00', endTime: (h + 1) + ':00', price, originPrice: price,
      inventory: (name === 'B7' && free > 0) || (name === 'B4' && free > 1) || (name === 'B6' && free > 2) ? 1 : 0,
      inSell: 'AVALIABLE_FOR_SALE', reserveId: `private-${name}-${h}`, pieceId: h, mergedCells: 1,
      commodityId: 'private-sku', lock: false, overdue: false, curUserOrder: null,
    })),
  })) as MatrixCourt[];
  edit?.(records);
  const send: typeof fetch = async (_url, options) => {
    offered.push(JSON.parse(String(options?.body)).tools.map((t: any) => t.function.name));
    const next = steps[calls.model++];
    const step = typeof next === 'function' ? next() : next;
    if (!step) throw new Error('脚本已用完');
    if (step instanceof Error) throw step;
    if (step instanceof Response) return step;
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{
      id: 'call-' + calls.model, type: 'function', function: { name: step.name, arguments: JSON.stringify(step.args) },
    }] } }] });
  };
  const run = async (): Promise<any> => agentReply(settings, { ...DEFAULT_CONFIG, maxPrice }, say(...[messages].flat()), {
    now, send, reads: {
      matrix: async () => { calls.matrix++; return records; },
      quote: async () => { calls.quote++; if (quote instanceof Error) throw quote; return quote; },
    },
  });
  return { run, calls, offered };
}

const read = (...texts: string[]) => readWorkflow(say(...texts));
const branches = ({ book, watch, release }: ReturnType<typeof read>) =>
  [book && 'book', watch && 'watch', release && 'release'].filter(Boolean).join('+');

test('识别条件分支，标点、语序和口语连写不影响结果', () => {
  for (const [text, expected] of Object.entries({
    '有两块就订，不够就捡漏': 'book+watch',
    '够就订不够就捡漏': 'book+watch',
    '周六14点到16点 B7 B4 够两块就订 不够捡漏': 'book+watch',
    '如果周六有两块，就订，没有的话，帮我挂捡漏': 'book+watch',
    '有两块就订，否则捡漏': 'book+watch',
    '帮我订周六两块，不够就捡漏': 'book+watch',
    '只查B7和B4，够就订，不够捡漏': 'book+watch',
    '不要直接捡漏，先看够不够，够就订，不够再捡漏': 'book+watch',
    '够就订，不够就捡漏，捡漏盯到周五晚上8点': 'book+watch',
    '能订就订，没开售就定时抢': 'book+release',
    '先别订，查一下够不够两块，够了再订': 'book',
    '够就订，不够就不订': 'book',
    '周六有没有两块，没有就捡漏': 'watch',
  })) {
    const flow = read(text);
    assert.equal(flow.mode, 'conditional', text);
    assert.equal(branches(flow), expected, text);
  }
});

test('只读说法与排除场地、直接挂任务、普通提问分开；互相矛盾时标记为不明确', () => {
  const cases = {
    query: ['仅查询周六下午两块场', '只查询，不预约', '不预约，看看有没有场', '先别订，帮我看看余场', '只看不订', '别订，只是问问',
      '不要预约，也不要挂任务', '查周六的场，先不要下单', '仅试算'],
    open: [slots, '帮我订场', '不要订A1，其他都行', '别订 V 区，帮我订两块', '不要预约别的场地', '只看B区，帮我订两块',
      '直接挂捡漏任务，周六14到16点B7B4两块', '帮我挂个捡漏，有两块就订', '先挂捡漏，不下单', '定时抢周六，抢不到就捡漏',
      '周六订满了吗', '可预约的场地有哪些', '帮我取消周六的预约', '预约规则是什么', '捡漏任务怎么收费', '有两块吗',
      '超过500就不要订了，帮我订两块', '合适就订'],
    unclear: ['仅查询，但是帮我订两块', '不预约，帮我挂捡漏', '只查询，够就订，不够捡漏'],
  };
  for (const [mode, texts] of Object.entries(cases))
    for (const text of texts) assert.equal(read(text).mode, mode, text);
});

test('卡价条件按整单换算，扣卡授权和原价上限不算卡价条件，说不清的数字不猜', () => {
  const cases: [string, unknown][] = [
    ['卡价不超过440就订', { max: 44000 }], ['两块，整单卡价440以内就订，不够就捡漏', { max: 44000 }],
    ['卡价低于440元才订', { max: 43999 }], ['帮我订两块，卡价最多 440.5', { max: 44050 }],
    ['总价500以内卡价440以内就订', { max: 44000 }], ['有合格卡价才订', {}], ['能用储值卡才订', {}],
    ['卡价四百四以内就订', 'unclear'], ['每块卡价不超过220就订', 'unclear'], ['卡价不超过9折就订', 'unclear'],
    ['440以内的卡价就订', 'unclear'],
    ['查一下卡价', undefined], ['扣卡上限440，帮我订两块', undefined], ['原价不超过500，帮我订两块', undefined],
  ];
  for (const [text, card] of cases) assert.deepEqual(read(text).card, card, text);
  assert.deepEqual(read('卡价四百四以内就订', questions.cardPrice, '440元').card, { max: 44000 });
  assert.equal(read('卡价不超过440就订', '试算', '不限卡价了，帮我订').card, undefined);
});

test('明确暂停挂任务按只读处理，改条件、换任务和条件分支不受影响', () => {
  const cases = {
    query: ['先别挂，只改成一块', '先别挂', '先不要挂任务', '不要捡漏，先只查余场', '不要捡漏', '先别挂捡漏任务', '这个捡漏任务先别挂了',
      '捡漏先不挂，改成B6', '别急着挂，就改成一块', '暂时别挂定时抢场', '先别抢，改成一块', '先不要挂任务，也别订', '那就不挂了'],
    open: ['不要捡漏了，直接订', '先别挂捡漏，改成定时抢', '不要定时，直接挂捡漏任务', '直接挂捡漏任务', '挂捡漏，不要挂太久',
      '不挂任务，帮我订两块', '不要挂周日的捡漏，改周六'],
    conditional: ['先别挂，看看够不够，够就订', '先不要挂任务，有两块就订，不够就捡漏', '够就订，不够就先别挂', '够就订，不够不要挂捡漏'],
  };
  for (const [mode, texts] of Object.entries(cases))
    for (const text of texts) {
      const flow = read('直接挂捡漏任务', '捡漏，2026-12-26', text);
      assert.deepEqual([flow.mode, flow.latest], [mode, true], text);
    }
  assert.equal(branches(read('不要直接捡漏，先看够不够，够就订，不够再捡漏')), 'book+watch');
  assert.equal(branches(read('先不要挂任务，有两块就订，不够就捡漏')), 'book+watch');
  for (const text of ['够就订，不够就先别挂', '够就订，不够不要挂捡漏']) assert.equal(branches(read(text)), 'book', text);
  // 排除场地、日期或只限时长时没有新要求，沿用上文。
  for (const text of ['不要挂A1', '不要挂周日的', '不要盯太晚']) {
    assert.equal(read('直接挂捡漏任务', '捡漏', text).mode, 'open', text);
    assert.equal(read('只查询', '试算', text).mode, 'query', text);
  }
  // 暂停一直有效，直到用户重新要求。只说“挂上吧”也能恢复，条件请求则仍须先查库存。
  assert.equal(read('直接挂捡漏任务', '捡漏', '先别挂', '试算', '改成 B6').mode, 'query');
  for (const text of ['挂捡漏任务', '好，挂上吧', '那就挂吧']) assert.equal(read('先别挂', '试算', text).mode, 'open', text);
  assert.equal(read('够就订，不够就捡漏', '捡漏', '挂上吧').mode, 'conditional');
});

test('补充条件时沿用上文要求，新的明确要求会替换旧要求', () => {
  const kept = read('够就订，不够就捡漏', '想订哪一天的场？', '周六下午两点到四点，B7、B4');
  assert.deepEqual([kept.mode, branches(kept), kept.latest], ['conditional', 'book+watch', false]);
  assert.equal(branches(read('帮我订周六两块', '从几点打到几点？', '14到16点，不够就捡漏')), 'book+watch');
  assert.equal(read('只查询周六', '试算', '周日呢').mode, 'query');
  assert.equal(read('先别订，查一下', '试算', '帮我订').mode, 'open');
  assert.equal(read('够就订，不够就捡漏', '捡漏', '先不订了，只查询').mode, 'query');
  assert.equal(read('只查询', '试算', '不够就捡漏').book, false);
  // 助手消息不参与识别。
  assert.equal(read('你好', '够就订，不够就捡漏', '周六').mode, 'open');
});

test('条件请求按实际库存进入唯一分支，结果只含用户说过的条件', async () => {
  const closed = (records: MatrixCourt[]) => records.forEach(c => c.rowList.forEach(r => { r.inSell = 'NO_AVALIABLE_FOR_SALE'; }));
  const cases: [string, World, string, string[]][] = [
    [conditional, { free: 2 }, 'prepareBooking', ['ask', 'previewBooking', 'prepareBooking', 'queryCardPrice']],
    [conditional, { free: 1 }, 'prepareWatchTask', ['ask', 'previewBooking', 'prepareWatchTask']],
    [conditional, { edit: closed }, 'previewBooking', ['ask', 'previewBooking']],
    [conditional, { price: 12501 }, 'previewBooking', ['ask', 'previewBooking']],
    [slots + '有两块就订', { free: 1 }, 'previewBooking', ['ask', 'previewBooking']],
    [slots + '不够就捡漏', { free: 2 }, 'previewBooking', ['ask', 'previewBooking', 'queryCardPrice']],
    [slots + '有两块就订，没开售就定时抢', { edit: closed }, 'prepareReleaseTask', ['ask', 'previewBooking', 'prepareReleaseTask']],
  ];
  const actions: Record<string, string> = { prepareBooking: 'book', prepareWatchTask: 'watch', prepareReleaseTask: 'release', previewBooking: 'preview' };
  for (const [text, world, next, tools] of cases) {
    const f = setup(text, [query, call(next)], world);
    const reply = await f.run();
    assert.equal(reply.action, actions[next], text);
    assert.deepEqual(reply.params.courts, plan.courts);
    assert.equal(reply.params.courtsNeeded, 2);
    assert.deepEqual(f.offered[1], tools, text);
    assert.deepEqual(f.calls, { model: 2, matrix: 1, quote: 0 });
  }
});

test('条件请求首轮不能用错误工具跳过查库存，查完也不能走到其他分支', async () => {
  for (const [name, args] of [['prepareWatchTask', plan], ['prepareReleaseTask', plan], ['previewBooking', plan], ['listTasks', {}]] as const) {
    const f = setup(conditional, [call(name, args)]);
    await assert.rejects(f.run(), /未能识别/, name);
    assert.deepEqual(f.offered[0], ['ask', 'prepareBooking', 'queryCardPrice', 'queryAvailableCourts']);
    assert.equal(f.calls.matrix, 0);
  }
  const direct = setup(conditional, [call('prepareBooking', plan), call('prepareWatchTask')], { free: 1 });
  assert.equal((await direct.run()).action, 'watch');
  assert.equal(direct.calls.matrix, 1);
  for (const [text, free, name] of [
    [conditional, 2, 'prepareWatchTask'], [conditional, 1, 'prepareBooking'],
    [slots + '有两块就订', 1, 'prepareWatchTask'], [slots + '不够就捡漏', 2, 'prepareBooking'],
  ] as const) await assert.rejects(setup(text, [query, call(name)], { free }).run(), /未能识别/, text + name);
});

test('库存缺页或有本人订单时中止，不进入捡漏分支', async () => {
  for (const edit of [
    (records: MatrixCourt[]) => { records.pop(); },
    (records: MatrixCourt[]) => { records[0].rowList.pop(); },
    (records: MatrixCourt[]) => { records[0].rowList[0].curUserOrder = { id: 'private-order' }; },
  ]) {
    const f = setup(conditional, [query, call('prepareWatchTask')], { free: 0, edit });
    await assert.rejects(f.run(), /未能确认完整场次/);
    assert.equal(f.calls.model, 1);
  }
});

test('沿用上文的条件时仍可查看任务，也不能直接挂捡漏', async () => {
  const messages = [conditional, '捡漏，2026-12-26', '我的任务呢'];
  assert.deepEqual(await setup(messages, [call('listTasks')]).run(), { action: 'tasks' });
  const f = setup(messages, [call('prepareWatchTask', plan)]);
  await assert.rejects(f.run(), /未能识别/);
  assert.equal(f.calls.matrix, 0);
});

test('仅查询时每一轮都不提供可提交方案，仍可查卡价和本地视图', async () => {
  for (const text of [slots + '仅查询', slots + '不预约，看看有没有', slots + '先别挂，只改成一块']) {
    for (const free of [1, 2]) {
      const f = setup(text, [query, call('previewBooking')], { free });
      const reply = await f.run();
      assert.equal(reply.action, 'preview');
      assert.equal(reply.inventory.status, free === 2 ? 'available' : 'insufficient');
      assert.ok(f.offered.flat().every(name => !prepare.includes(name)));
    }
    for (const name of prepare) await assert.rejects(setup(text, [call(name, plan)]).run(), /未能识别/);
    for (const name of prepare) await assert.rejects(setup(text, [query, call(name)], { free: 1 }).run(), /未能识别/);
  }
  const card = setup(slots + '只查询卡价', [call('queryCardPrice', plan), call('previewBooking')]);
  assert.equal((await card.run()).inventory.cardPrice, 44000);
  assert.deepEqual(await setup('不预约，看看我的任务', [call('listTasks')]).run(), { action: 'tasks' });
});

test('明确直接挂任务时一轮生成草稿，不查场馆', async () => {
  for (const [text, name, action] of [
    ['直接挂捡漏任务，有两块就订', 'prepareWatchTask', 'watch'], ['挂定时抢场任务', 'prepareReleaseTask', 'release'],
  ]) {
    const f = setup(slots + text, [call(name, plan)]);
    const reply = await f.run();
    assert.equal(reply.action, action);
    assert.equal('inventory' in reply, false);
    assert.equal(f.offered[0].length, 14);
    assert.deepEqual(f.calls, { model: 1, matrix: 0, quote: 0 });
  }
});

test('说法矛盾或卡价上限不清时先追问，不查场馆也不出方案', async () => {
  const cases: [string, string, string][] = [
    ['仅查询，但是帮我订两块', 'prepareBooking', questions.action],
    ['不预约，帮我挂捡漏', 'prepareWatchTask', questions.action],
    ['卡价四百四以内就订', 'queryAvailableCourts', questions.cardPrice],
    ['每块卡价不超过220，帮我订', 'prepareBooking', questions.cardPrice],
  ];
  for (const [text, name, question] of cases) {
    const f = setup(slots + text, [call(name, plan)]);
    assert.deepEqual(await f.run(), { action: 'ask', text: question });
    assert.equal(f.calls.matrix, 0);
  }
});

test('卡价条件由程序询价核对，不满足时没有订场方案，也不产生扣卡授权', async () => {
  const text = slots + '卡价不超过 440 就订';
  const passed = setup(text, [query, call('prepareBooking')]);
  const reply = await passed.run();
  assert.equal(reply.action, 'book');
  assert.equal(reply.inventory.cardPrice, 44000);
  assert.deepEqual(reply.params, plan);
  assert.doesNotMatch(JSON.stringify(reply), /cardPay|maxCardPayment|confirm/);
  assert.deepEqual(passed.calls, { model: 2, matrix: 1, quote: 1 });

  for (const quote of [44001, null]) {
    for (const first of [query, call('queryCardPrice', plan), call('prepareBooking', plan)]) {
      const f = setup(text, [first, call('previewBooking')], { quote });
      assert.equal((await f.run()).action, 'preview');
      assert.deepEqual(f.offered[1], ['ask', 'previewBooking']);
      await assert.rejects(setup(text, [first, call('prepareBooking')], { quote }).run(), /未能识别/);
    }
  }
  // 直接订场附带卡价条件时同样核对，模型漏查也不能跳过。
  const direct = setup(slots + '帮我订，整单卡价 440 以内', [call('prepareBooking', plan), call('previewBooking')], { quote: 44001 });
  assert.equal((await direct.run()).action, 'preview');
  assert.equal(direct.calls.quote, 1);
  // 任务草稿不保存卡价条件，要提醒用户另填扣卡上限。
  const task = await setup(slots + '卡价 440 以内就订，不够就捡漏', [query, call('prepareWatchTask')], { free: 1 }).run();
  assert.match(task.timing, /卡价条件不会写入任务/);
  assert.equal(task.params.maxPrice, undefined);
});

test('用户没给原价上限时按系统上限试算，恰好等于上限可订，多一分不可订', async () => {
  const three = { ...plan, courts: ['B7', 'B6', 'B4'], courtsNeeded: 3 };
  const over = setup('帮我订三块', [call('prepareBooking', three), call('previewBooking')], { free: 3 });
  const reply = await over.run();
  assert.deepEqual([reply.action, reply.inventory.status, reply.inventory.totalPrice], ['preview', 'overBudget', 75000]);
  assert.deepEqual(over.offered[1], ['ask', 'previewBooking']);
  assert.equal(reply.params.maxPrice, undefined);

  for (const [maxPrice, userMax, status] of [
    [50000, undefined, 'available'], [49999, undefined, 'overBudget'], [60000, undefined, 'available'],
    [60000, 500, 'available'], [60000, 499.99, 'overBudget'],
  ] as const) {
    const f = setup(slots + '有没有', [call('previewBooking', { ...plan, maxPrice: userMax })], { maxPrice });
    assert.equal((await f.run()).inventory.status, status, `${maxPrice}/${userMax}`);
  }
  await assert.rejects(setup('帮我订两块', [call('prepareBooking', plan), call('prepareBooking')], { maxPrice: 49999 }).run(), /未能识别/);
});

test('后续轮次模型故障时只展示已查到的结果，不出订场或任务方案', async t => {
  for (const text of [conditional, slots, slots + '仅查询']) {
    for (const free of [1, 2]) {
      for (const failure of [down(), new Error('private-network')]) {
        const f = setup(text, [query, failure], { free });
        const reply = await f.run();
        assert.equal(reply.action, 'preview');
        assert.deepEqual(reply.params, plan);
        assert.equal(reply.inventory.status, free === 2 ? 'available' : 'insufficient');
        assert.match(reply.timing, /仅展示已查到的结果/);
        assert.doesNotMatch(JSON.stringify(reply), /private-/);
        assert.deepEqual(f.calls, { model: 2, matrix: 1, quote: 0 });
      }
    }
  }
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const late = () => { deadline.abort(); return call('prepareWatchTask'); };
  const reply = await setup(conditional, [query, late], { free: 1 }).run();
  assert.deepEqual([reply.action, reply.inventory.status], ['preview', 'insufficient']);
});

test('没有可信结果、询价失败或模型违规时仍报错，不降级', async () => {
  await assert.rejects(setup(conditional, [down()]).run(), /暂时不可用/);
  await assert.rejects(setup(conditional, [query, down()], { edit: records => { records.pop(); } }).run(), /未能确认完整场次/);
  await assert.rejects(setup(conditional, [query, call('queryCardPrice')], { quote: new Error('private-quote') }).run(), /未能确认完整场次或卡价/);
  for (const step of [call('createOrder'), call('prepareWatchTask', { courts: ['A2'] }), call('prepareWatchTask', { cardPay: true })])
    await assert.rejects(setup(conditional, [query, step], { free: 1 }).run(), /未能识别/);
});
