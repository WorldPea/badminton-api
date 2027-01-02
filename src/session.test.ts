import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { MatrixCourt } from './api.ts';
import { agentReply, agentSettings } from './modules/badminton/agent/index.ts';
import { editMaxPrice, sessionReply, type BookingSession } from './modules/badminton/agent/session.ts';
import { DEFAULT_CONFIG } from './config.ts';
import { SessionStore, sessionId } from './core/session.ts';

const idA = 'session-a-0123456789';
const idB = 'session-b-0123456789';
const keep = async (value: unknown) => ({ value, result: value });

test('会话标识只接受定长的安全字符，不带标识时按旧客户端处理', () => {
  assert.equal(sessionId(undefined), undefined);
  assert.equal(sessionId(idA), idA);
  for (const id of ['', 'short', 'a'.repeat(65), idA + '/..', idA + ', ' + idB, [idA, idB]])
    assert.throws(() => sessionId(id), /会话标识无效/);
});

test('不同会话和不同模块的存储互不可见', async () => {
  const booking = new SessionStore();
  const notes = new SessionStore();
  await booking.run(idA, () => keep('B7'));
  for (const [store, id] of [[booking, idB], [notes, idA]] as const) {
    await store.run(id, async value => {
      assert.equal(value, undefined);
      return { value: 'other', result: undefined };
    });
  }
  await booking.run(idA, async value => {
    assert.equal(value, 'B7');
    return { value, result: undefined };
  });
});

test('闲置到期后不再返回旧值，期间每次使用重新计时', async () => {
  let time = 0;
  const store = new SessionStore({ ttlMs: 100, now: () => time });
  const read = () => store.run(idA, async value => ({ value: value ?? 'new', result: value }));
  await read();
  time = 99;
  assert.equal(await read(), 'new');
  time = 198;
  assert.equal(await read(), 'new');
  time = 298;
  assert.equal(await read(), undefined);
  time = 500;
  await store.run(idB, () => keep(1));
  assert.equal(store.size, 1);
});

test('超过容量时清理最久未用的会话，处理中的会话不清理', async () => {
  const store = new SessionStore({ capacity: 2 });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const slow = store.run('slow', async () => { await gate; return { value: 'slow', result: 'done' }; });
  for (const id of ['one', 'two', 'three']) await store.run(id, () => keep(id));
  release();
  assert.equal(await slow, 'done');
  assert.equal(store.size, 2);
  const read = (id: string) => store.run(id, async value => ({ value, result: value }));
  assert.equal(await read('slow'), 'slow');
  assert.equal(await read('three'), 'three');
  assert.equal(await read('one'), undefined);
  assert.equal(store.size, 2);
});

test('同一会话的并发请求依次执行，前一个失败不影响后一个，也不覆盖旧值', async () => {
  const store = new SessionStore<number>();
  const order: string[] = [];
  const add = (name: string, id = idA) => store.run(id, async (value = 0) => {
    order.push(name + ' start');
    await new Promise(resolve => setTimeout(resolve, 5));
    order.push(name + ' end');
    if (name === 'bad') throw new Error('失败');
    return { value: value + 1, result: value + 1 };
  });
  const results = await Promise.allSettled([add('a'), add('bad'), add('c'), add('other', idB)]);
  assert.deepEqual(results.map(r => r.status === 'fulfilled' ? r.value : r.reason.message), [1, '失败', 2, 1]);
  assert.deepEqual(order.filter(o => !o.startsWith('other')), ['a start', 'a end', 'bad start', 'bad end', 'c start', 'c end']);
  assert.equal(order[1], 'other start');
});

// 以下通过真实的单次决策验证订场会话，模型回复和库存均为虚构。
const now = Date.parse('2026-12-22T10:30:00+08:00');
const settings = agentSettings({ baseUrl: 'https://example.test/v1', model: 'demo', apiKey: 'fake-key' });
const config = { ...DEFAULT_CONFIG, maxPrice: 50000 };
const plan = { date: '2026-12-26', window: ['14:00', '16:00'], courts: ['B7', 'B6', 'B4'], courtsNeeded: 2, maxPrice: 400 };
/** 与 plan 一致的完整原话。首轮会核对模型是否自行填写条件，只说“捡漏”不足以得到草稿。 */
const slots = '周六 14-16 点，按 B7、B6、B4 要两块，';
const full = slots + '原价不超过 400 元，';
type Call = [name: string, args?: Record<string, unknown>];

/** 模拟一页对话：保留历史文字和会话，每条消息指定模型依次给出的工具调用。 */
function chat() {
  let value: BookingSession | undefined;
  let history: { role: string; content: string }[] = [];
  const free = new Set(['B7', 'B4', 'A2']);
  const prices = { full: 10000, card: 8000 as number | null };
  const stats = { model: 0, matrix: 0, quote: 0 };
  const sent: string[] = [];
  const reads = {
    matrix: async () => {
      stats.matrix++;
      return ['B7', 'B6', 'B5', 'B4', 'A2'].map(name => ({ name, rowList: [14, 15, 20, 21].map(h => ({
        startTime: h + ':00', endTime: h + 1 + ':00', price: prices.full, inventory: free.has(name) ? 1 : 0, inSell: 'AVALIABLE_FOR_SALE',
        reserveId: 'private-' + name + h, commodityId: 'private-sku', pieceId: h, curUserOrder: null,
      })) })) as unknown as MatrixCourt[];
    },
    quote: async () => { stats.quote++; return prices.card; },
  };
  const say = async (text: string, ...calls: Call[]) => {
    const messages = [...history.slice(-10), { role: 'user', content: text }];
    let i = 0;
    const send: typeof fetch = async (_url, options) => {
      stats.model++;
      sent.push(String(options?.body));
      const [name, args = {}] = calls[i++] ?? assert.fail('不应再请求模型：' + text);
      return Response.json({ choices: [{ message: { tool_calls: [
        { id: 'call-' + i, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
    };
    const done = await sessionReply(value, messages, config, { reads, now },
      limited => agentReply(settings, config, messages, { reads: limited, send, now }));
    value = done.value;
    const reply: any = done.result;
    if (reply.action === 'ask' || reply.params)
      history = [...messages, { role: 'assistant', content: reply.text ?? JSON.stringify(reply.params).slice(0, 700) }];
    return reply;
  };
  return {
    say, stats, free, prices, sent,
    session: () => value, reset: (cleared: BookingSession | undefined) => { value = cleared; },
  };
}

test('只改一个条件时直接在旧草稿上修改，不请求模型，其余条件原样保留', async () => {
  const cases: [string, Record<string, unknown>][] = [
    ['只改间隔为15秒', { intervalMs: 15000 }],
    ['把间隔改成 20 秒，其他不变', { intervalMs: 20000 }],
    ['场地顺序不变，只改间隔为１５秒', { intervalMs: 15000 }],
    ['只改成一块', { courtsNeeded: 1 }],
    ['上限改为300元', { maxPrice: 300 }],
    ['上限从400改成300', { maxPrice: 300 }],
    ['上限400改到300元', { maxPrice: 300 }],
    ['间隔从 12 秒改成 15 秒', { intervalMs: 15000 }],
    ['把 B4 换成 A2', { courts: ['B7', 'B6', 'A2'] }],
    ['去掉 b6', { courts: ['B7', 'B4'] }],
    ['加上 A2', { courts: ['B7', 'B6', 'B4', 'A2'] }],
    ['改成 20-22', { window: ['20:00', '22:00'], until: '2026-12-25T21:00' }],
  ];
  for (const [text, patch] of cases) {
    const f = chat();
    const first = await f.say(full + '捡漏', ['prepareWatchTask', { ...plan, intervalSeconds: 12 }]);
    const reply = await f.say(text);
    assert.equal(reply.action, 'watch', text);
    assert.deepEqual(reply.params, { ...first.params, ...patch }, text);
    assert.deepEqual(f.stats, { model: 1, matrix: 0, quote: 0 }, text);
  }
});

test('模型改错未提及的场地顺序、块数、限额、日期和动作时，全部以旧草稿为准', async () => {
  const f = chat();
  const first = await f.say(full + '捡漏', ['prepareWatchTask', plan]);
  const wrong = { date: '2026-12-27', window: ['20:00', '22:00'], courts: ['B4', 'A2'], courtsNeeded: 1, maxPrice: 500 };
  const reply = await f.say('麻烦每隔 15 秒刷新看看，谢谢', ['prepareReleaseTask', { ...wrong, daysBefore: 1 }]);
  assert.equal(reply.action, 'watch');
  assert.deepEqual(reply.params, { ...first.params, intervalMs: 15000 });
  const day = await f.say('改到周日吧，麻烦了', ['prepareWatchTask', { ...wrong, intervalSeconds: 60 }]);
  assert.deepEqual({ ...day.params, until: undefined }, { ...first.params, date: '2026-12-27', intervalMs: 15000, until: undefined });
  assert.equal(day.params.until, '2026-12-26T15:00', '默认截止随新日期重算');
  const single = await f.say('麻烦要一块场地', ['prepareWatchTask', wrong]);
  assert.deepEqual(single.params, { ...day.params, courtsNeeded: 1 });
  await f.say('改成两块');
  const faster = await f.say('间隔短一点', ['prepareWatchTask', { ...wrong, intervalSeconds: 8 }]);
  assert.deepEqual(faster.params, { ...day.params, intervalMs: 8000 }, '“短一点”不是钟点');
  await f.say('间隔改回15秒', ['prepareWatchTask', { ...wrong, intervalSeconds: 15 }]);
  const same = await f.say('就这样，辛苦了', ['prepareWatchTask', wrong]);
  assert.deepEqual(same.params, day.params);
  const card = await f.say('扣卡上限改成 450', ['prepareWatchTask', { ...wrong, maxPrice: 450 }]);
  assert.equal(card.params.maxPrice, 400, '扣卡上限不能当成原价上限');
  const cheaper = await f.say('原价上限再低一点', ['prepareWatchTask', { ...wrong, maxPrice: undefined }]);
  assert.equal(cheaper.params.maxPrice, 400, '模型漏传不等于取消上限');
});

test('手改原价上限只更新这一项，之后改其他条件时沿用，无效金额不写入', async () => {
  const f = chat();
  const first = await f.say(full + '捡漏', ['prepareWatchTask', plan]);
  const before = f.session();
  for (const bad of [0, -1, 380.123, 500.01, '380', '', undefined, NaN]) assert.throws(() => editMaxPrice(before, bad, config), /原价上限需大于 0/);
  assert.deepEqual(f.session(), before);
  f.reset(editMaxPrice(before, 380, config));
  assert.deepEqual((await f.say('只改间隔为15秒')).params, { ...first.params, maxPrice: 380, intervalMs: 15000 });
  assert.equal((await f.say('原价上限改成400元')).params.maxPrice, 400);
  assert.equal(editMaxPrice(undefined, 380, config).draft, undefined, '会话失效后不凭空生成草稿');
});

test('旧助手显式清空原价后，改间隔和模型回传旧金额都不能恢复上限', async () => {
  const f = chat();
  await f.say(full + '捡漏', ['prepareWatchTask', plan]);
  const before = f.session();
  const cleared = editMaxPrice(before, null, config);
  assert.equal(before?.draft?.maxPrice, 400);
  assert.ok(cleared.draft && !Object.hasOwn(cleared.draft, 'maxPrice'));
  f.reset(cleared);
  assert.equal((await f.say('只改间隔为15秒')).params.maxPrice, undefined);
  const day = await f.say('改到周日吧，麻烦了', ['prepareWatchTask', { ...plan, date: '2026-12-27' }]);
  assert.equal(day.params.date, '2026-12-27');
  assert.equal(day.params.maxPrice, undefined);
  assert.equal(editMaxPrice(undefined, null, config).draft, undefined);
});

test('用户点名的场地以外不得加入，只调先后时不得减少场地', async () => {
  for (const [text, courts] of [['加上 B5，放最前面', ['A2', 'B5', 'B7', 'B6', 'B4']], ['优先 B4', ['B4', 'B7']]] as const) {
    const f = chat();
    await f.say(full + '捡漏', ['prepareWatchTask', plan]);
    const before = f.session();
    assert.deepEqual(await f.say(text, ['prepareWatchTask', { ...plan, courts }]),
      { action: 'ask', text: '可以选哪些场地？请按优先顺序列出，例如 B7、B6、B4。' });
    assert.deepEqual(f.session(), before);
  }
  const f = chat();
  await f.say(full + '捡漏', ['prepareWatchTask', plan]);
  const reply = await f.say('优先 B4', ['prepareWatchTask', { ...plan, courts: ['B4', 'B7', 'B6'] }]);
  assert.deepEqual(reply.params.courts, ['B4', 'B7', 'B6']);
});

test('不适用或无效的修改会追问，不改变已有草稿', async () => {
  const f = chat();
  await f.say(full + '定时', ['prepareReleaseTask', plan]);
  const before = f.session();
  assert.match((await f.say('只改间隔为15秒')).text, /不是捡漏任务/);
  assert.match((await f.say('只改成四块')).text, /同时订几块/);
  assert.match((await f.say('上限改为 600 元')).text, /不超过 500 元/);
  assert.deepEqual(f.session(), before);
  const early = await f.say('改成提前 1 天早上 9 点开抢', ['prepareReleaseTask', { ...plan, date: '2026-12-25', daysBefore: 1, at: '09:00' }]);
  assert.equal(early.params.date, plan.date, '开抢时刻里的钟点不影响打球日期');
  assert.equal(early.params.at, '09:00:00');
  assert.equal(early.params.daysBefore, 1);
  assert.deepEqual(early.params.window, plan.window);
});

test('“刚才那两块”只认实际选中的场地，并重新检查库存', async () => {
  const f = chat();
  const first = await f.say(full + '查余场', ['previewBooking', plan]);
  assert.deepEqual(first.inventory.selected, ['B7', 'B4']);
  f.free.add('B6');
  const book = await f.say('就订刚才那两块');
  assert.equal(book.action, 'book');
  assert.deepEqual(book.params.courts, ['B7', 'B4']);
  assert.equal(book.params.courtsNeeded, 2);
  assert.equal(book.params.maxPrice, 400);
  assert.deepEqual(f.stats, { model: 1, matrix: 2, quote: 0 });

  f.free.delete('B4');
  const gone = await f.say('就订刚才那两块');
  assert.equal(gone.action, 'preview', '已被订走时不能换成 B6');
  assert.equal(gone.inventory.status, 'insufficient');
  assert.match((await f.say('就订刚才那两块')).text, /直接写出场号/);
});

test('模型对“刚才那两块”给出其他场地时仍锁定实际选择，块数不符则追问', async () => {
  const f = chat();
  await f.say(full + '查余场', ['previewBooking', plan]);
  f.free.add('B6');
  const reply = await f.say('麻烦帮忙把刚才选的那两块场地订了', ['prepareBooking', plan]);
  assert.equal(reply.action, 'book');
  assert.deepEqual(reply.inventory.selected, ['B7', 'B4']);
  assert.equal(f.stats.matrix, 2, '同一条消息只读取一次场次');
  assert.match((await f.say('就订刚才那三块')).text, /直接写出场号/);
  assert.match((await f.say('就订那块')).text, /直接写出场号/);

  const other = chat();
  await other.say(full + '捡漏', ['prepareWatchTask', plan]);
  assert.match((await other.say('就订刚才那两块')).text, /直接写出场号/);
  assert.equal(other.stats.model, 1);
});

test('改了日期或排除了场地后，不再沿用之前选中的场地', async () => {
  for (const [text, call] of [
    ['改到周日再看看', ['previewBooking', { ...plan, date: '2026-12-27', courts: ['B6'], courtsNeeded: 1 }]],
    ['改成捡漏，去掉 B4', undefined],
  ] as [string, Call | undefined][]) {
    const f = chat();
    await f.say(full + '查余场', ['previewBooking', plan]);
    f.free.clear();
    await f.say(text, ...(call ? [call] : []));
    assert.match((await f.say('就订刚才那两块')).text, /直接写出场号/);
  }
});

test('按库存分支的请求改条件后重新核对，结果与动作不符时不沿用模型结论', async () => {
  const f = chat();
  const query: Call = ['queryAvailableCourts', { ...plan, courts: ['B6', 'B4'] }];
  const first = await f.say('周六 14-16 点，原价不超过 400 元，B6、B4 要两块，够就订，不够就捡漏', query, ['prepareWatchTask']);
  assert.equal(first.action, 'watch');
  assert.equal((await f.say('只改间隔为15秒')).params.intervalMs, 15000);
  // 模型误把块数留在两块，查出不足。按用户说的一块重新核对，应走订场分支。
  const one = await f.say('只改成一块', query, ['prepareWatchTask']);
  assert.equal(one.action, 'book');
  assert.deepEqual(one.inventory.selected, ['B4']);
  assert.equal(one.params.courtsNeeded, 1);
  assert.equal(one.params.intervalMs, undefined);
});

test('第一份草稿误用卡价或扣卡上限作为原价时先追问，明确的原价仍可采用', async () => {
  for (const text of ['卡价不超过 300 元', '扣卡上限 300 元', '原价不超过 400，卡价不超过 300 元']) {
    const f = chat();
    const reply = await f.say(slots + '捡漏，' + text, ['prepareWatchTask', { ...plan, maxPrice: 300 }]);
    assert.equal(reply.action, 'ask', text);
    assert.match(reply.text, /原价上限，还是卡价/);
    assert.equal(f.session()?.draft, undefined);
  }
  const f = chat();
  const reply = await f.say(slots + '捡漏，原价和卡价都不超过 400 元', ['prepareWatchTask', plan]);
  assert.equal(reply.params.maxPrice, 400);
});

test('对话里提过卡价条件时，改场地后仍按条件重新询价', async () => {
  const f = chat();
  const first = await f.say(slots + '整单卡价不超过 90 元就订', ['queryAvailableCourts', plan], ['prepareBooking']);
  assert.equal(first.action, 'book');
  f.prices.card = 20000;
  const reply = await f.say('去掉 B6', ['queryAvailableCourts', plan], ['previewBooking']);
  assert.equal(reply.action, 'preview');
  assert.deepEqual(reply.params.courts, ['B7', 'B4']);
});

/** 旧草稿为捡漏、两块、原价上限 400 元。wrong 模拟模型把卡价填进原价上限，并把块数改成一块。 */
async function cardChat(text: string, amount: number) {
  const f = chat();
  await f.say(full + '捡漏', ['prepareWatchTask', plan]);
  const wrong = { ...plan, courtsNeeded: 1, maxPrice: amount };
  return { ...f, wrong, reply: await f.say(text, ['prepareWatchTask', wrong]) };
}

test('补充或修改卡价、折后价和扣卡条件时，原价上限和块数都不变', async () => {
  for (const text of ['整单卡价不超过 300 元', '折后价 300 以内', '会员价低于 300 元', '卡价上限改成 300', '卡价从 380 改成 300 元',
    '不超过 300 元的卡价', '卡价不超过300块', '卡价总价最多 300 元', '实付 300 元以内', '扣卡最多 300', '储值卡扣款上限从 350 改成 300 元',
    '每块卡价不超过 300 元', '原价不变，卡价改成 300 元', '卡价上限放宽点', '取消卡价上限']) {
    const { reply } = await cardChat(text, 300);
    assert.equal(reply.action, 'watch', text);
    assert.deepEqual([reply.params.maxPrice, reply.params.courtsNeeded], [400, 2], text);
  }
  const f = chat();
  await f.say(full + '捡漏', ['prepareWatchTask', plan]);
  f.prices.card = 30000;
  const query: Call = ['queryAvailableCourts', { ...plan, courtsNeeded: 1, maxPrice: 380 }];
  const book = await f.say('卡价不超过 380 就订', query, ['prepareBooking']);
  assert.equal(book.action, 'book');
  assert.deepEqual([book.params.maxPrice, book.params.courtsNeeded, book.inventory.cardPrice], [400, 2, 30000]);
  f.prices.card = 39000;
  assert.equal((await f.say('卡价不超过 380 就订', query, ['previewBooking'])).action, 'preview', '改回两块后仍按卡价条件核对');
});

test('同一句话里的原价和卡价各归各的，写明的原价照常修改', async () => {
  for (const [text, maxPrice] of [
    ['原价不超过 350，卡价不超过 300', 350], ['卡价不超过 300，原价上限改成 350 元', 350], ['原价上限350卡价300', 350],
    ['上限改成350，卡价不超过 300', 350], ['原价和卡价都不超过 350', 350], ['卡价不变，上限改成 350', 350],
    ['不看卡价，原价不超过 350', 350], ['原价从 400 降到 350 元', 350], ['不限价了', undefined],
  ] as const) {
    const f = chat();
    await f.say(full + '捡漏', ['prepareWatchTask', plan]);
    const reply = await f.say(text, ['prepareWatchTask', { ...plan, courtsNeeded: 1, maxPrice: 300 }]);
    assert.deepEqual([reply.params.maxPrice, reply.params.courtsNeeded], [maxPrice, 2], text);
  }
  const { reply } = await cardChat('改成一块，卡价不超过 190', 190);
  assert.deepEqual([reply.params.maxPrice, reply.params.courtsNeeded], [400, 1]);
});

test('分不清是原价还是卡价、块数是说明还是修改时追问，不改草稿也不请求模型', async () => {
  for (const [text, question] of [
    ['用储值卡，上限 300 元', /原价上限，还是卡价/], ['卡价不超过 300，上限改成 350', /原价上限，还是卡价/],
    ['300 元以内就刷卡', /原价上限，还是卡价/], ['原价不变，改成 300 元', /原价上限，还是卡价/], ['一块卡价不超过 190', /同时订几块/],
  ] as const) {
    const f = chat();
    await f.say(full + '捡漏', ['prepareWatchTask', plan]);
    const before = f.session();
    assert.match((await f.say(text)).text, question, text);
    assert.deepEqual(f.session(), before);
    assert.equal(f.stats.model, 1);
  }
  const { say, wrong } = await cardChat('卡价不超过 300 元', 300);
  assert.match((await say('改成 280 元')).text, /原价上限，还是卡价/, '前面说过卡价时，单独的金额不能默认算原价');
  assert.equal((await say('原价上限改成 350 元', ['prepareWatchTask', wrong])).params.maxPrice, 350);
});

test('回答卡价追问时给出的金额不会写进原价上限', async () => {
  const f = chat();
  await f.say(full + '查余场', ['previewBooking', plan]);
  assert.match((await f.say('每块卡价不超过 200 就订', ['prepareBooking', plan])).text, /卡价条件按整单比较/);
  // 模型误按原价 380 元查询，得出超预算。实际总价 400 元未超原价上限，卡价 80 元也合格。
  const reply = await f.say('380 元', ['queryAvailableCourts', { ...plan, maxPrice: 380 }], ['previewBooking']);
  assert.equal(reply.action, 'book');
  assert.equal(reply.params.maxPrice, 400);
  assert.equal(reply.inventory.cardPrice, 8000);
});

test('明说仅查询或先不订时只展示试算，不恢复旧的订场或任务方案', async () => {
  for (const [kind, opening] of [['prepareWatchTask', '捡漏'], ['prepareReleaseTask', '定时'], ['prepareBooking', '预约']]) {
    for (const text of ['先不订，改成一块', '仅查询，改成一块', '先别下单，只改成一块', '先别挂，只改成一块']) {
      const f = chat();
      await f.say(full + opening, [kind, plan]);
      const reply = await f.say(text, ['queryAvailableCourts', { ...plan, courtsNeeded: 1 }], ['previewBooking']);
      assert.equal(reply.action, 'preview', kind + text);
      assert.equal(reply.params.courtsNeeded, 1);
      assert.equal(reply.inventory.status, 'available');
      // 只读要求在后续改条件时仍有效，直到用户重新说要订或挂任务。
      assert.equal((await f.say('去掉 B6')).action, 'preview');
      assert.equal((await f.say('改成捡漏')).action, 'watch');
    }
  }
});

test('查询任务和追问不清除草稿，之后仍可只改一个条件', async () => {
  const f = chat();
  const first = await f.say(full + '捡漏', ['prepareWatchTask', plan]);
  const before = f.session();
  assert.deepEqual(await f.say('查看当前任务', ['listTasks']), { action: 'tasks' });
  assert.equal((await f.say('换个时间', ['ask', { field: 'window' }])).action, 'ask');
  await assert.rejects(f.say('查查', ['unknownTool']));
  assert.deepEqual(f.session(), before);
  assert.deepEqual((await f.say('只改间隔为15秒')).params, { ...first.params, intervalMs: 15000 });
});

test('会话失效后不凭旧对话拼草稿，条件说全后恢复正常', async () => {
  const f = chat();
  await f.say(full + '查余场', ['previewBooking', plan]);
  for (const cleared of [undefined, { ...f.session()!, stadiumId: 1 }]) {
    f.reset(cleared);
    assert.match((await f.say('就订刚才那两块')).text, /已失效/);
    assert.match((await f.say('只改间隔为15秒', ['prepareWatchTask', plan])).text, /已失效/);
    assert.match((await f.say('改成捡漏', ['prepareWatchTask', plan])).text, /已失效/);
    assert.deepEqual(await f.say('查看当前任务', ['listTasks']), { action: 'tasks' });
    const full = await f.say('周六 14-16 点，按 B7、B6、B4 要两块，捡漏', ['prepareWatchTask', plan]);
    assert.equal(full.action, 'watch');
    assert.equal((await f.say('只改间隔为15秒')).params.intervalMs, 15000);
  }
});

test('会话只保存选场条件和选中场号，不含库存、报价或授权，模型也收不到选中的场地', async () => {
  const f = chat();
  await f.say(full + '查卡价', ['queryCardPrice', plan], ['previewBooking']);
  assert.deepEqual(f.session(), {
    stadiumId: config.stadiumId, draft: { action: 'preview', ...plan }, selected: ['B7', 'B4'],
  });
  await f.say('刚才那两块多少钱', ['previewBooking', plan]);
  assert.doesNotMatch(f.sent.join(), /private-|reserveId|selected|\["B7","B4"\]/);
  await assert.rejects(f.say('就订刚才那两块，电话 13800000000'), /手机号/);
});

test('HTTP 入口按请求头隔离会话，旧客户端和笔记模块不受影响', async t => {
  const prevAssistant = process.env.BADMINTON_ASSISTANT;
  process.env.BADMINTON_ASSISTANT = 'legacy';
  t.after(() => {
    if (prevAssistant === undefined) delete process.env.BADMINTON_ASSISTANT;
    else process.env.BADMINTON_ASSISTANT = prevAssistant;
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-session-'));
  const src = path.join(dir, 'src');
  fs.cpSync(import.meta.dirname, src, { recursive: true, filter: f => !f.endsWith('.test.ts') });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(dir, 'modules.local.json'), '{"modules":{"badminton":true,"knowledge":true}}');
  fs.writeFileSync(path.join(dir, 'agent.local.json'), JSON.stringify({ baseUrl: 'https://mock.invalid/v1', model: 'offline', apiKey: 'fake' }));

  const realFetch = globalThis.fetch;
  let modelCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string | URL, options: RequestInit) => {
    assert.equal(String(url), 'https://mock.invalid/v1/chat/completions');
    modelCalls++;
    assert.doesNotMatch(String(options.body), /session-[ab]/);
    const notes = String(options.body).includes('searchNotes');
    return Response.json({ choices: [{ message: { tool_calls: [{ id: 'call-1', type: 'function', function: {
      name: notes ? 'searchNotes' : 'prepareWatchTask',
      arguments: JSON.stringify(notes ? { term: '测试' } : { ...plan, date: '2099-12-19' }),
    } }] } }] });
  });
  let server!: http.Server;
  const listen = http.Server.prototype.listen;
  const intercept = t.mock.method(http.Server.prototype, 'listen', function (this: http.Server) {
    server = this;
    return listen.call(this, { port: 0, host: '127.0.0.1' });
  });
  t.mock.method(console, 'log', t.diagnostic.bind(t));
  await import(path.join(src, 'server.ts'));
  intercept.mock.restore();
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  if (!server.listening) await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const post = async (text: string, id?: string, route = '', extra = {}) => {
    const response = await realFetch(`http://127.0.0.1:${address.port}/api/agent${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(id === undefined ? {} : { 'X-Agent-Session': id }) },
      body: JSON.stringify({ messages: [{ role: 'user', content: text }], ...extra }),
    });
    return { status: response.status, data: await response.json() as any };
  };

  const opening = full.replace('周六', '2099-12-19') + '捡漏';
  assert.equal((await post(opening, idA)).data.params.intervalMs, 10000);
  const calls = modelCalls;
  const edits = await Promise.all([post('只改间隔为15秒', idA), post('只改成一块', idA)]);
  assert.equal(modelCalls, calls);
  assert.deepEqual(edits.map(e => [e.data.params.intervalMs, e.data.params.courtsNeeded]), [[15000, 2], [15000, 1]]);
  assert.equal((await post(opening, idB)).data.params.intervalMs, 10000, '其他会话看不到这份草稿');
  assert.equal((await post(opening)).data.params.intervalMs, 10000, '旧客户端仍由模型处理');
  assert.equal((await post('查测试', idA, '?module=knowledge')).data.action, 'text');
  assert.equal((await post('只改间隔为20秒', idA)).data.params.courtsNeeded, 1);

  const before = modelCalls;
  assert.equal((await post('捡漏', 'bad id')).status, 400);
  assert.equal((await post('捡漏', idA, '', { session: idA })).status, 400);
  assert.equal((await post('捡漏', undefined, '', { model: 'other' })).status, 400);
  assert.equal(modelCalls, before);
  assert.equal(fs.existsSync(path.join(dir, 'data', 'tasks.json')), false);
});
