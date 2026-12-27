import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MatrixCourt } from './api.ts';
import { runScenario, tool } from './eval/harness.ts';
import { createBookingAssistant } from './modules/badminton/agent/assistant.ts';
import { agentReply, agentSettings, type AgentReads } from './modules/badminton/agent/index.ts';
import type { Preferences } from './modules/badminton/agent/preferences.ts';
import { questions } from './modules/badminton/agent/prompt.ts';
import { checkFirst, priceQuestion, readRequest } from './modules/badminton/agent/semantics.ts';
import { sessionReply, statelessReply, type BookingSession } from './modules/badminton/agent/session.ts';
import { preferencePlan, preferenceScope } from './modules/badminton/agent/preferences.ts';
import { readWorkflow } from './modules/badminton/agent/workflow.ts';
import { DEFAULT_CONFIG } from './config.ts';

/** 脚本化模型故意给出与原话不符的草稿。相对日期都按注入的 now 推算，不看真实时间，不访问网络。 */
const now = Date.parse('2026-12-22T10:30:00+08:00'); // 周二
const settings = agentSettings({ baseUrl: 'https://example.test/v1', model: 'demo', apiKey: 'fake-key' });
const config = { ...DEFAULT_CONFIG, maxPrice: 50000 };
const plan = { date: '2026-12-26', window: ['14:00', '16:00'], courts: ['B7', 'B6', 'B4'], courtsNeeded: 2 };
const slots = '周六 14-16 点，按 B7、B6、B4 要两块，';
const names = [...Array.from({ length: 10 }, (_, i) => 'A' + (i + 1)), ...Array.from({ length: 7 }, (_, i) => 'B' + (i + 1)), 'V1', 'V2'];
type Call = [name: string, args?: Record<string, unknown>];
type World = { at?: number; free?: string[]; card?: number; habits?: Preferences | (() => Preferences | undefined); stateless?: boolean };

/** 与页面一样回传历史：追问写入历史，普通视图不写。 */
function chat({ at = now, free = names, card = 8000, habits, stateless = false }: World = {}) {
  let value: BookingSession | undefined;
  let history: { role: string; content: string }[] = [];
  const stats = { model: 0, dates: [] as string[], quote: 0, habits: 0 };
  const prompts: string[] = [];
  const reads: AgentReads = {
    matrix: async date => {
      stats.dates.push(date);
      return names.map(name => ({ name, rowList: Array.from({ length: 15 }, (_, i) => i + 8).map(h => ({
        startTime: String(h).padStart(2, '0') + ':00', endTime: String(h + 1).padStart(2, '0') + ':00', price: 10000,
        inventory: free.includes(name) ? 1 : 0, inSell: 'AVALIABLE_FOR_SALE', reserveId: name + h, commodityId: 'sku', pieceId: h, curUserOrder: null,
      })) })) as unknown as MatrixCourt[];
    },
    quote: async () => { stats.quote++; return card; },
  };
  const readPreferences = habits && (() => { stats.habits++; return typeof habits === 'function' ? habits() : habits; });
  const say = async (text: string, ...calls: Call[]): Promise<any> => {
    const messages = [...history.slice(-10), { role: 'user', content: text }];
    let i = 0;
    const send: typeof fetch = async (_url, options) => {
      stats.model++;
      prompts.push(JSON.parse(String(options?.body)).messages[0].content);
      const [name, args = {}] = calls[i++] ?? assert.fail('不应再请求模型：' + text);
      return Response.json({ choices: [{ message: { tool_calls: [
        { id: 'call-' + i, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
    };
    const decide = (scoped: AgentReads, allowed?: () => Preferences | undefined) =>
      agentReply(settings, config, messages, { reads: scoped, send, now: at, readPreferences: allowed });
    const options = { reads, now: at, readPreferences };
    let reply: any;
    if (stateless) reply = await statelessReply(messages, config, options, decide);
    else ({ value, result: reply } = await sessionReply(value, messages, config, options, decide));
    if (reply.action === 'ask' || reply.params)
      history = [...messages, { role: 'assistant', content: reply.text ?? `${reply.action}，${reply.params.date}，${reply.params.window.join('–')}` }];
    return reply;
  };
  return { say, stats, prompts, session: () => value, reset: () => { value = undefined; } };
}

const watch = (patch: Record<string, unknown> = {}): Call => ['prepareWatchTask', { ...plan, ...patch }];
const pick = ({ params }: any, keys: string[]) => Object.fromEntries(keys.map(k => [k, params?.[k]]));

test('首份草稿有分歧先列出两种理解，明确排除和凭空限额直接去掉', async () => {
  const cases: [string, Record<string, unknown>, Record<string, unknown>?][] = [
    // 错日期
    [slots + '捡漏', { date: '2026-12-27' }],
    ['明晚 20-22 点，B7、B6、B4 要两块，捡漏', { date: '2026-12-24', window: ['20:00', '22:00'] }, { date: '2026-12-23', window: ['20:00', '22:00'] }],
    ['下周六 14-16 点，B7、B6、B4 要两块，捡漏', {}, { date: '2027-01-02' }],
    ['1月3号 14-16 点，B7、B6、B4 要两块，捡漏', { date: '2026-12-28' }, { date: '2027-01-03' }],
    ['12-26（周六）14-16，B7、B6、B4 要两块，捡漏', { date: '2026-12-25' }],
    ['不是周日，是周六，14-16 点，B7、B6、B4 要两块，捡漏', { date: '2026-12-27' }],
    // 时段，含上午下午弄反
    ['周六下午两点到四点，B7、B6、B4 两块，捡漏', { window: ['08:00', '10:00'] }],
    ['周六 2 点到 4 点，B7、B6、B4 两块，捡漏', { window: ['16:00', '18:00'] }],
    ['周六上午 10 点到 12 点，B7、B6、B4 两块，捡漏', { window: ['20:00', '22:00'] }, { window: ['10:00', '12:00'] }],
    ['周六晚上 8 点到 10 点，B7、B6、B4 两块，捡漏', { window: ['08:00', '10:00'] }, { window: ['20:00', '22:00'] }],
    ['周六中午 12 点到 2 点，B7、B6、B4 两块，捡漏', {}, { window: ['12:00', '14:00'] }],
    ['周六下午两点打两个小时，B7、B6、B4 两块，捡漏', { window: ['14:00', '15:00'] }],
    // 场号和先后
    [slots + '捡漏', { courts: ['B4', 'B6', 'B7'] }],
    [slots + '捡漏', { courts: ['B7', 'B6', 'B4', 'A2'] }],
    [slots + '捡漏', { courts: ['B7', 'B6'] }],
    ['周六 14-16 点，B6、B4 要两块，优先 B7，捡漏', { courts: ['B6', 'B4', 'B7'] }],
    // 漏掉排除项
    ['周六 14-16 点，不要 A1，按 B7、B6、B4 要两块，捡漏', { courts: ['A1', 'B7', 'B6', 'B4'] }],
    ['周六 14-16 点，不要 A1，A2，要 B7、B6、B4 两块，捡漏', { courts: ['A2', 'B7', 'B6', 'B4'] }],
    ['周六 14-16 点，不要 B6，其他场地都行，要两块，捡漏', {}, { courts: ['B7', 'B4'] }],
    ['周六 14-16 点，别给我 A1 和 A2，按 B7、B6、B4 要两块，捡漏', { courts: ['A1', 'A2'] }],
    ['周六 14-16 点，按 B7、B6、B4 要两块，A8 到 A10 不要，捡漏', { courts: ['B7', 'A9', 'B6', 'B4'] }],
    ['周六 14-16 点，V 区别选，按 B7、B6、B4 要两块，捡漏', { courts: ['V1', 'B7', 'B6', 'B4'] }],
    // 块数
    [slots + '捡漏', { courtsNeeded: 1 }],
    ['周六 14-16 点，B7 和 B4 各一块，捡漏', { courts: ['B7', 'B4'], courtsNeeded: 1 }, { courts: ['B7', 'B4'] }],
    // 原价上限
    [slots + '原价不超过 400 元，捡漏', { maxPrice: 450 }, { maxPrice: 400 }],
    [slots + '总价 400 以内，捡漏', {}, { maxPrice: 400 }],
    [slots + '捡漏', { maxPrice: 300 }, { maxPrice: undefined }],
    [slots + '不限价，捡漏', { maxPrice: 300 }, { maxPrice: undefined }],
  ];
  for (const [text, wrong, right = {}] of cases) {
    const f = chat();
    let reply = await f.say(text, watch(wrong));
    if (/不要 A1，按|不要 B6|A8 到 A10 不要|V 区别选/.test(text) || (wrong.maxPrice === 300 && !text.includes('不限价'))) {
      assert.equal(reply.action, 'watch', text);
    } else {
      assert.equal(reply.action, 'ask', text);
      assert.equal(f.session()?.draft, undefined);
      const expected = { ...plan, ...right };
      if (/别给我 A1 和 A2/.test(text)) {
        assert.equal(reply.text, questions.courts);
        reply = await f.say('按 B7、B6、B4', watch(expected));
      } else {
        assert.match(reply.text, /请确认.*还是/, text);
        const answer = reply.text.split(/是 |，还/)[1];
        reply = await f.say(answer, watch(wrong));
      }
    }
    assert.equal(reply.action, 'watch', `${text} → ${reply.text}`);
    const expected = { ...plan, maxPrice: undefined, ...right };
    assert.deepEqual(pick(reply, Object.keys(expected)), expected, text);
  }
});

test('动作有分歧先追问，明确只查询时不生成任务', async () => {
  const cases: [string, string, string][] = [
    ['挂捡漏任务', 'prepareReleaseTask', 'ask'], ['定时抢', 'prepareWatchTask', 'ask'], ['捡漏', 'previewBooking', 'watch'],
    ['帮我订', 'prepareWatchTask', 'ask'], ['查一下余场', 'prepareWatchTask', 'preview'], ['查一下余场', 'prepareBooking', 'preview'],
  ];
  for (const [text, tool, action] of cases) assert.equal((await chat().say(slots + text, [tool, plan])).action, action, text + tool);
  // 改回订场后仍要核对库存，不够时只展示试算。
  const f = chat({ free: ['B7'] });
  assert.equal((await f.say(slots + '帮我订', watch())).action, 'ask');
  assert.equal((await f.say('立即订场', watch())).action, 'preview');
  assert.deepEqual(await chat().say(slots.slice(0, -1), watch()), { action: 'ask', text: questions.action });
  for (const [text, tool] of [['帮我抢', 'prepareReleaseTask'], ['帮我抢', 'prepareBooking'], ['先定时抢，抢不到就捡漏', 'prepareWatchTask'],
    ['帮我订', 'prepareReleaseTask'], ['帮我订', 'previewBooking']])
    assert.notEqual((await chat().say(slots + text, [tool, plan])).action, 'ask', text + tool);
});

// 这条跨年样本已用于定位问题。报告未保留模型参数，按固定预期构造两种工具回复。
const yearTurn = '跨完年碰上的头一个周六，晚上七点到九点，帮我试算一下订一块羽毛球场要多少钱。两小时得在同一块场打，先看 B6，再看 A3，最后看 B2，就这三块。只查余场算原价就行，别查卡，也别下单。';
const yearTurnNow = Date.parse('2026-12-30T09:00:00+08:00');
const yearTurnParams = { date: '2027-01-02', window: ['19:00', '21:00'] as [string, string], courts: ['B6', 'A3', 'B2'], courtsNeeded: 1 };

for (const version of ['legacy', 'plan'] as const) {
  test(`${version} 跨年只查一块，三块候选按顺序选出同场两小时，原价 200 元`, async () => {
    const app = createBookingAssistant(version, () => yearTurnNow);
    const result = await runScenario({
      id: version + '-year-turn', category: '首轮核对', title: '跨年只查',
      target: (messages, send, reads) => app.reply('year-turn-offline', () => settings, config, messages, { send, reads }),
      turns: [{
        messages: [{ role: 'user', content: yearTurn }], world: { free: ['A3', 'B2'], price: 10000 },
        expect: { outcome: 'preview', params: yearTurnParams, matrix: 1, matrixDate: '2027-01-02', quote: 0,
          inventory: { status: 'available', available: ['A3', 'B2'], selected: ['A3'], totalPrice: 20000, cardPrice: undefined } },
        toolOnly: true, model: [version === 'legacy' ? tool('previewBooking', yearTurnParams)
          : tool('planBooking', { operation: 'new', mode: 'preview', ...yearTurnParams })],
      }],
    });
    assert.deepEqual(result.failures, []);
  });
}

test('问价、同场和候选总数分别核对，不替用户改块数', () => {
  const request = (content: string) => readRequest([{ role: 'user', content }], config, yearTurnNow);
  for (const [text, needed] of [
    ['订一块羽毛球场要多少钱', 1], ['订一块，连续两小时都要在同一块场打，B6、A3', 1],
    ['要一块，中间不要换场，先看 B6，再看 A3，最后看 B2，就这三块', 1],
    ['要两块，按 B6、A3、B2 的顺序，就这三块', 2],
    ['要两块，两个小组各自打满两小时，先看 B6，再看 A3，最后看 B2，就这三块', 2],
    ['B6、A3、B2 各自订一块', 3],
    ['订两块要多少钱，先看 B6，再看 A3，最后看 B2，就这三块候选', 2],
    ['要 1 片，先看 B4，再看 A2，就这 2 片', 1],
    ['B6、A3、B2，这三块都订', 3], ['B6、A3、B2，就要这三块', 3],
    ['要两块，少一块都不行', 2], ['要两块，算算每一块多少钱', 2],
  ] as const) assert.deepEqual(request(text).said.courtsNeeded?.options, [needed], text);
  assert.equal(request('B6、A3、B2，一块原价多少钱').said.courtsNeeded?.options, undefined);
  assert.equal(request('先看 B6，再看 A3，最后看 B2，就这三块').said.courtsNeeded, undefined);
  for (const text of [yearTurn, yearTurn.replace('跨完年碰上的头一个周六', '2027年1月2日')]) {
    const req = request(text);
    assert.deepEqual(req.said.courtsNeeded?.options, [1]);
    assert.match(checkFirst(req, { ...yearTurnParams, action: 'preview', courtsNeeded: 3 }).ask!, /块数/);
    assert.match(checkFirst(req, { ...yearTurnParams, action: 'preview', date: '2027-01-03' }).ask!, /日期/);
  }
  for (const text of ['订一块，B6、A3、B2，就这两块', '要两块，一块也行，B6、A3、B2，就这三块'])
    assert.equal(request(text).said.courtsNeeded?.pick, true, text);
});

test('原话矛盾或有歧义时追问，并点名是哪一项', async () => {
  const rest = '，B7、B6、B4 要两块，捡漏';
  const cases: [string, RegExp, Record<string, unknown>?][] = [
    ['周六 27 号 14-16 点' + rest, /日期请确认.*2026-12-26（周六）.*2026-12-27（周日）/],
    ['明天周四 14-16 点' + rest, /日期请确认.*12-23（周三）/, { date: '2026-12-24' }],
    ['周末 14-16 点' + rest, /日期请确认.*12-26（周六）.*12-27（周日）/],
    ['周六上午 14-16 点' + rest, /时段.*上午.*14:00/],
    ['周六 8 点到 10 点' + rest, /时段请确认.*08:00–10:00.*20:00–22:00/, { window: ['08:00', '10:00'] }],
    ['周六下午两点半到四点半' + rest, /时段.*整点/],
    ['周六 14-16 点，B7、B6、B4 要两块，一块也行，捡漏', /块数请确认.*2 块.*1 块/],
    ['周六 14-16 点，B7、B6、B4 要一到两块，捡漏', /块数请确认/],
    [slots + '原价不超过 400，总价上限 450，捡漏', /原价上限请确认.*400 元.*450 元/, { maxPrice: 400 }],
    [slots + '用储值卡，上限 300 元，捡漏', /原价上限，还是卡价/, { maxPrice: 300 }],
    [slots + '卡价不超过 380，捡漏', /原价上限，还是卡价/, { maxPrice: 380 }],
    ['周六 14-16 点，只要 B 区，要两块，捡漏', /场地请确认/, { courts: ['B7', 'A7'] }],
    ['周六 14-16 点，B7、B6 都行，要两块，捡漏', /场地请确认/, { courts: ['B7', 'A7'] }],
    ['周六 14-16 点，B7、B6、B4，不要 B7、B6，要两块，捡漏', /同时订几块/],
  ];
  for (const [text, question, wrong] of cases) {
    const f = chat();
    const reply = await f.say(text, watch(wrong));
    assert.equal(reply.action, 'ask', text);
    assert.match(reply.text, question, text);
    assert.equal(f.session()?.draft, undefined, text);
  }
});

test('用户没说而模型自行填写的必要条件要追问，纯查询可以先看结果但不留作草稿', async () => {
  const cases: [string, string][] = [
    ['捡漏', questions.date], ['周六捡漏', questions.window], ['周六下午，B7、B6、B4 要两块，捡漏', questions.window],
    ['周六下午两点，B7、B6、B4 要两块，捡漏', questions.window], ['周六 14-16 点，要两块，捡漏', questions.courts],
    ['周六 14-16 点，不要 A1，要两块，捡漏', questions.courts], ['周六 14-16 点，B7、B6、B4，捡漏', questions.courtsNeeded],
    ['14-16 点，B7、B6、B4 要两块，捡漏', questions.date], ['周六下午帮我订两块', questions.window],
  ];
  for (const [text, question] of cases)
    for (const stateless of [false, true]) assert.deepEqual(await chat({ stateless }).say(text, watch()), { action: 'ask', text: question }, text);
  assert.deepEqual(await chat().say('周六下午帮我订两块', ['previewBooking', plan]), { action: 'ask', text: questions.window });

  const f = chat();
  const seen = await f.say('查周六下午的余场', ['previewBooking', plan]);
  assert.equal(seen.action, 'preview');
  assert.match(seen.timing, /时段、场地、块数由助手暂填/);
  assert.deepEqual(f.session(), { stadiumId: config.stadiumId, selected: ['B7', 'B6'] });
  assert.deepEqual(await f.say('那就挂捡漏', watch()), { action: 'ask', text: questions.window });
  assert.deepEqual(await chat().say('查周六下午的余场', ['previewBooking', { ...plan, window: ['08:00', '10:00'] }]), { action: 'ask', text: questions.window });
});

test('正常说法不追问，正确的草稿原样采用', async () => {
  const two = { courts: ['B7', 'B4'] };
  const cases: [string, Record<string, unknown>?][] = [
    [slots + '捡漏'], ['12-26 14-16 按 B7、B6、B4 顺序要两块，捡漏'], ['2026-12-26 14:00-16:00 b7 b6 b4 两块 捡漏'],
    ['12月26日（周六）下午2点到4点，B7、B6、B4，2块场，捡漏'], ['26号下午两点到四点，B7/B6/B4 两块，盯一下'], ['这周六下午 2-4 点 B7、B6、B4 两块捡漏'],
    ['麻烦帮我挂个捡漏，周六14点到16点，B7、B6、B4，要两块场地，谢谢'], ['周六，14点开始打两小时，B7、B6、B4 两块，捡漏'],
    ['大后天 14-16 点，B7、B4 两块，捡漏', { ...two, date: '2026-12-25' }], ['周二 14-16 点，B7、B4 两块，捡漏', { ...two, date: '2026-12-22' }],
    ['周二 14-16 点，B7、B4 两块，捡漏', { ...two, date: '2026-12-29' }], ['周六或周日 14-16 点，B7、B4 两块，捡漏', { ...two, date: '2026-12-27' }],
    ['元旦 14-16 点，B7、B4 两块，捡漏', { ...two, date: '2027-01-01' }], ['1-2 14-16 点，B7、B4 两块，捡漏', { ...two, date: '2027-01-02' }],
    ['圣诞节 14-16 点，B7、B4 两块，捡漏', { ...two, date: '2026-12-25' }], ['十二月二十六号 14-16 点，B7、B4 两块，捡漏', two],
    ['周六 14 点到 18 点之间打两小时，B7、B4 两块，捡漏', two], ['周六 12 点到 2 点，B7、B4 两块，捡漏', { ...two, window: ['12:00', '14:00'] }],
    ['周六 14-16 或 16-18 点，B7、B4 两块，捡漏', { ...two, window: ['16:00', '18:00'] }],
    ['周六 14-16 点，先 B7 再 B4，两块，捡漏', two], ['周六 14-16 点，B4、B7 优先，两块，捡漏', { courts: ['B4', 'B7'] }], ['周六 14-16 点，B 区要两块，捡漏'],
    ['周六 14-16 点，B2 到 B7 里挑两块，捡漏', { courts: ['B2', 'B3', 'B4', 'B5', 'B6', 'B7'] }], ['周六 14-16 点，场地随便，要两块，捡漏'], ['周六 14-16 点，除了 A 区都行，要两块，捡漏'],
    ['周六 14-16 点，先 B 区后 A 区，要两块，捡漏', { courts: ['B7', 'B6', 'A7'] }], ['周六 14-16 点，7 号场和 4 号场，要两块，捡漏', two],
    ['周六 14-16 点，B7 一块，B4 一块，捡漏', two], ['周六 14-16 点，B7、B4 每块两小时，一共两块，捡漏', two],
    ['周六 14-16 点，B7、B4 两块，多少钱？没场就捡漏', two], ['周六 14-16 点，B7、B4 至少两块，捡漏', two],
    ['两个人打，周六 14-16 点，B7 一块，捡漏', { courts: ['B7'], courtsNeeded: 1 }], ['约一场球，周六 14-16 点，B7、B4 两块，捡漏', two],
    [slots + '捡漏，盯到周五晚上 8 点'], [slots + '捡漏，盯 3 小时，每 15 秒查一次'], [slots + '捡漏，原价不超过 400 元', { maxPrice: 400 }],
    [slots + '捡漏，两块最多四百块', { maxPrice: 400 }], [slots + '捡漏，卡价不超过 380 元'], [slots + '捡漏，每块不超过 200 元', { maxPrice: 400 }],
    [slots + '捡漏，一块不超过 200 元'], ['早上好，周六 14-16 点，B7、B4 两块，捡漏', two], ['今晚帮我盯一下周六 14-16 点的场，B7、B4 两块', two],
    ['12.26 14-16 点 B7、B4 两块 扣卡不超过 440，捡漏', two], ['周六 14-16 点，两块，B7、B4 不要拆场，捡漏', two],
  ];
  for (const [text, right = {}] of cases) {
    for (const stateless of [false, true]) {
      const reply = await chat({ stateless }).say(text, watch(right).toSpliced(0, 1, text.includes('没场就') ? 'queryAvailableCourts' : 'prepareWatchTask') as Call,
        ['previewBooking']);
      assert.notEqual(reply.action, 'ask', `${text} → ${reply.text}`);
      const expected = { ...plan, ...right };
      assert.deepEqual(pick(reply, Object.keys(expected)), expected, text);
      assert.doesNotMatch(reply.timing, /暂填/, text);
    }
  }
  const release = await chat().say(slots + '周四早上 7 点开抢，定时', ['prepareReleaseTask', plan]);
  assert.deepEqual(pick(release, ['date', 'window', 'at']), { date: plan.date, window: plan.window, at: '07:00:00' }, '开抢时刻不是打球日期和时段');
  const f = chat();
  await f.say(slots + '定时', ['ask', { field: 'release' }]);
  assert.deepEqual(pick(await f.say('提前 2 天，早上 7 点', ['prepareReleaseTask', { ...plan, daysBefore: 2, at: '07:00' }]), Object.keys(plan)), plan);
});

test('跨多条消息补齐条件时合并核对，后说的覆盖先说的', async () => {
  const f = chat();
  assert.equal((await f.say('帮我挂捡漏', ['ask', { field: 'date' }])).text, questions.date);
  assert.equal((await f.say('周六下午', ['ask', { field: 'window' }])).text, questions.window);
  // 模型漏掉“下午”，又编造场地。时段按两条消息合起来理解。
  assert.match((await f.say('两点到四点', watch({ window: ['08:00', '10:00'] }))).text, /14:00–16:00.*08:00–10:00/);
  assert.equal((await f.say('14:00–16:00', watch())).text, questions.courts);
  assert.equal((await f.say('B7、B4，不要 A1', ['ask', { field: 'courtsNeeded' }])).text, questions.courtsNeeded);
  const reply = await f.say('2', watch({ courts: ['A1', 'B7', 'B4'] }));
  assert.equal(reply.action, 'watch');
  assert.deepEqual(pick(reply, Object.keys(plan)), { ...plan, courts: ['B7', 'B4'] });
  assert.equal((await f.say('只改间隔为15秒')).params.intervalMs, 15000, '草稿生成后按旧草稿修改');

  const changes: [string[], Record<string, unknown>][] = [
    [[slots.replace('周六', '周日') + '捡漏', '改成周六'], {}], [[slots.replace('两块', '一块') + '捡漏', '还是两块吧'], {}],
    [['周六 16-18 点，B7、B6、B4 要两块，捡漏', '14-16 点'], {}], [['周六 14-16 点，A2、A3 要两块，捡漏', 'B7、B6、B4'], {}],
    [[slots + '捡漏', '不要 B6'], { courts: ['B7', 'B4'] }], [['周六 14-16 点，按 B7、B4 要两块，捡漏', '加上 A2'], { courts: ['B7', 'B4', 'A2'] }],
    [['周六 14-16 点，不要 B7，按 B6、B4 要两块，捡漏', '还是按 B7、B6、B4'], {}],
    [['周六 8 点到 10 点，B7、B6、B4 要两块，捡漏', '晚上'], { window: ['20:00', '22:00'] }],
    [['周六 27 号 14-16 点，B7、B6、B4 要两块，捡漏', '26 号'], {}], [['周六 14-16 点，B7、B6、B4 要两块，一块也行，捡漏', '两块'], {}],
    [[slots + '捡漏，上限 400', '总价上限改成 450'], { maxPrice: 450 }], [['周六 14-16 点，按 B6、B4、B7 要两块，捡漏', '优先 B7'], {}],
    [['周六 14-16 点，按 B4、B6、B7 要两块，捡漏', '顺序反过来'], {}], [[slots + '捡漏', '卡价不超过 380'], {}],
  ];
  for (const [texts, right] of changes) {
    for (const stateless of [false, true]) {
      const g = chat({ stateless });
      await g.say(texts[0], ['ask', { field: 'action' }]);
      const wrong = { date: '2026-12-25', window: ['10:00', '12:00'], courts: ['A5', 'A6', 'A7'], courtsNeeded: 3, maxPrice: 111 };
      const conflict = await g.say(texts[1], watch(wrong));
      assert.equal(conflict.action, 'ask', texts.join(' → '));
      assert.match(conflict.text, /日期请确认.*12-26.*12-25/, texts.join(' → '));
      const expected = { ...plan, ...right };
      const fixed = await g.say('12 月 26 日', watch(expected));
      assert.deepEqual(pick(fixed, Object.keys(expected)), expected, texts.join(' → ') + (fixed.text ?? ''));
    }
  }
});

test('条件不论先后、分几条说，草稿都与原话一致', () => {
  const dates = [['周六', '2026-12-26'], ['明天', '2026-12-23'], ['12-28', '2026-12-28'], ['元旦', '2027-01-01'], ['1月2号（周六）', '2027-01-02']];
  const windows = [['下午两点到四点', '14:00', '16:00'], ['20:00-22:00', '20:00', '22:00'], ['上午九点到十一点', '09:00', '11:00'], ['下午3点开始打两小时', '15:00', '17:00']];
  const courts = [['B7、B6', 'B7', 'B6'], ['按 A2、A3、B4 顺序', 'A2', 'A3', 'B4'], ['优先 B2，其次 A7、A6', 'B2', 'A7', 'A6'], ['不要 A1，要 B7、B4', 'B7', 'B4']];
  const others: [string, number, string, number?][] = [['两块', 2, ''], ['1块', 1, '原价不超过 400 元', 400], ['要两块场地', 2, '卡价不超过 300 元'], ['一片', 1, '上限 450，卡价不超过 380', 450]];
  const wrong = { action: 'watch' as const, date: '2026-12-24', window: ['17:00', '18:00'] as [string, string], courts: ['A9', 'A8'], courtsNeeded: 3, maxPrice: 111 };
  for (const [day, date] of dates) for (const [time, ...window] of windows) for (const [list, ...names] of courts) for (const [count, courtsNeeded, price, maxPrice] of others) {
    const parts = [day, time, list, count, price].filter(Boolean);
    for (let turn = 0; turn < parts.length; turn++) {
      const said = ['挂捡漏', ...parts.slice(turn), ...parts.slice(0, turn)];
      for (const texts of [[said.join('，')], [said.slice(0, 3).join('，'), said.slice(3).join('，')]]) {
        const messages = texts.flatMap((content, i) => [...(i ? [{ role: 'assistant', content: questions.window }] : []), { role: 'user', content }]);
        const request = readRequest(messages, config, now);
        const expected = { action: 'watch' as const, date, window: window as [string, string], courts: names, courtsNeeded, maxPrice };
        const { ask, assumed, next } = checkFirst(request, expected);
        assert.deepEqual({ ask, assumed, next }, { ask: undefined, assumed: [], next: expected }, texts.join(' → '));
        for (const field of ['date', 'window', 'courts', 'courtsNeeded', 'maxPrice'] as const) {
          const mismatch = checkFirst(request, { ...expected, [field]: wrong[field] });
          if (field === 'maxPrice' && !maxPrice) assert.deepEqual(mismatch.next, expected);
          else assert.match(mismatch.ask ?? '', /请确认/, texts.join(' → ') + field);
        }
      }
    }
  }
});

test('回答读不出具体值时不反复追问同一项，说清是卡价后也不再写进原价', async () => {
  const f = chat();
  await f.say('周六 14-16 点，要两块，捡漏', watch());
  assert.equal((await f.say('你定吧', watch())).action, 'watch');
  const g = chat();
  assert.equal((await g.say(slots + '用储值卡，上限 300 元，捡漏', watch({ maxPrice: 300 }))).text, priceQuestion);
  const reply = await g.say('是卡价', watch({ maxPrice: 300 }));
  assert.deepEqual([reply.action, reply.params.maxPrice], ['watch', undefined]);
  const h = chat();
  assert.match((await h.say(slots + '上限 400，总价上限 450，捡漏', watch({ maxPrice: 400 }))).text, /原价上限请确认/);
  assert.equal((await h.say('450', watch({ maxPrice: 400 }))).params.maxPrice, 450);
});

test('改正条件后按新条件重新查库存和卡价，结果只含用户说过的分支', async () => {
  const f = chat({ free: ['B7'] });
  const text = slots + '够就订，不够就捡漏';
  // 模型查错日期和场地得出“够”，按原话只有一块，应转为捡漏。
  const queryWrong: Call = ['queryAvailableCourts', { ...plan, date: '2026-12-27' }];
  assert.match((await f.say(text, queryWrong, ['prepareWatchTask'])).text, /日期请确认/);
  const short = await f.say('周六', queryWrong, ['prepareWatchTask']);
  assert.deepEqual([short.action, short.params.date, short.inventory.status], ['watch', plan.date, 'insufficient']);
  assert.deepEqual(f.stats.dates, ['2026-12-27', '2026-12-27', plan.date]);
  const g = chat();
  const one: Call = ['queryAvailableCourts', { ...plan, courtsNeeded: 1 }];
  assert.match((await g.say(text, one, ['prepareBooking'])).text, /块数请确认/);
  const enough = await g.say('两块', one, ['prepareBooking']);
  assert.deepEqual([enough.action, enough.inventory.selected], ['book', ['B7', 'B6']]);
  for (const [card, action] of [[8000, 'book'], [9100, 'preview']] as const) {
    const priced = chat({ card });
    const calls: Call[] = [['queryAvailableCourts', { ...plan, courts: ['B7', 'A2'] }], card > 9000 ? ['previewBooking'] : ['prepareBooking']];
    assert.match((await priced.say(slots + '整单卡价不超过 90 元就订', ...calls)).text, /场地请确认/);
    const reply = await priced.say('B7、B6、B4', ...calls);
    assert.equal(priced.stats.quote, 3);
    assert.deepEqual([reply.action, reply.params.courts, reply.params.maxPrice], [action, plan.courts, undefined]);
  }
  // 仅查询的要求在改正条件后仍有效。
  const h = chat();
  assert.match((await h.say(slots + '仅查询', ['previewBooking', { ...plan, courtsNeeded: 1 }])).text, /块数请确认/);
  const query = await h.say('两块', ['previewBooking', { ...plan, courtsNeeded: 1 }]);
  assert.deepEqual([query.action, query.params.courtsNeeded], ['preview', 2]);
});

test('相对日期以注入的时间为准，跨月、跨年和周日都按场馆日历推算', async () => {
  const rest = ' 14-16 点，B7、B4 两块，捡漏';
  for (const [at, text, date] of [
    ['2026-12-27T09:00:00+08:00', '下周六', '2027-01-02'], ['2026-12-27T09:00:00+08:00', '周六', '2027-01-02'],
    ['2026-12-31T23:30:00+08:00', '明天', '2027-01-01'], ['2026-12-30T16:30:00Z', '今天', '2026-12-31'],
    ['2026-12-30T09:00:00+08:00', '2 号', '2027-01-02'], ['2028-02-28T09:00:00+08:00', '后天', '2028-03-01'],
  ]) {
    const f = chat({ at: Date.parse(at) });
    const model = watch({ date: '2028-04-01', courts: ['B7', 'B4'] });
    const ask = await f.say(text + rest, model);
    assert.ok(ask.text.includes(date) && ask.text.includes('2028-04-01'));
    const reply = await f.say(date, model);
    assert.equal(reply.params?.date, date, `${at} ${text} ${reply.text ?? ''}`);
  }
});

const dateCases: [string, string, string, number, number, string[], string?][] = [
  ['圣诞节当天19到21，约A4一块', '2026-12-25', '2026-12-24', 19, 21, ['A4']],
  ['平安夜19到21订一片B2', '2026-12-24', '2026-12-25', 19, 21, ['B2']],
  ['跨年夜晚上九到十一点来一片V1', '2026-12-31', '2026-12-24', 21, 23, ['V1']],
  ['下个月二号中午12到14要一块A9', '2027-01-02', '2026-12-24', 12, 14, ['A9']],
  ['元旦那周的星期六14-16，给我预订V2一块', '2027-01-02', '2026-12-24', 14, 16, ['V2']],
  ['再过三天 17:00-19:00 订一块V1', '2026-12-25', '2026-12-24', 17, 19, ['V1']],
  ['月底最后一天预约B5 19-21一片', '2026-12-31', '2026-12-24', 19, 21, ['B5']],
  ['圣诞节那天晚上20-22点 B7 B6 一块', '2026-12-25', '2026-12-28', 20, 22, ['B7', 'B6'], 'prepareWatchTask'],
];
for (const [text, date, wrong, start, end, courts, tool = 'prepareBooking'] of dateCases) {
  test('首次日期分歧先追问，正确日期不多问 · ' + text, async () => {
    const params = { date, window: [start + ':00', end + ':00'], courts, courtsNeeded: 1 };
    const f = chat();
    // 最后一条没有要求挂任务。模型擅自给捡漏草稿时，先核对日期，再澄清动作。
    const model: Call = [tool, { ...params, date: wrong }];
    const mismatch = await f.say(text, model);
    assert.equal(mismatch.action, 'ask');
    assert.match(mismatch.text, /^日期请确认/);
    assert.ok(mismatch.text.includes(date) && mismatch.text.includes(wrong), mismatch.text);
    assert.equal(f.session()?.draft, undefined);
    const confirmed = await f.say(date, model);
    if (tool === 'prepareWatchTask') assert.deepEqual(confirmed, { action: 'ask', text: questions.action });
    else assert.deepEqual(confirmed.params, params);
    const correct = await chat().say(text, ['prepareBooking', params]);
    assert.equal(correct.action, 'book', correct.text);
    assert.deepEqual(correct.params, params);
    assert.doesNotMatch(correct.timing, /日期/);
  });
}

test('按场馆当地日期计算节日所在周、下月日期和相隔天数，跨年和闰日不漂移', () => {
  for (const [at, content, date] of [
    ['2022-12-20', '元旦那周的星期六', '2022-12-31'],
    ['2026-12-22', '元旦那周的周一', '2026-12-28'],
    ['2026-12-23', '跨完年碰上的头一个周六', '2027-01-02'],
    ['2026-12-23', '周六', '2026-12-26'],
    ['2027-12-29', '跨年后的第一个周六', '2028-01-01'],
    ['2027-01-02', '元旦那周的周日', '2027-01-03'],
    ['2026-12-26', '平安夜', '2027-12-24'],
    ['2026-12-22', '明年圣诞节', '2027-12-25'],
    ['2027-01-30', '下个月二十八号', '2027-02-28'],
    ['2028-01-30', '下月二十九日', '2028-02-29'],
    ['2028-01-31T16:30:00Z', '月底最后一天', '2028-02-29'],
    ['2027-02-10', '月底最后一天', '2027-02-28'],
    ['2026-12-30', '再过 3 天', '2027-01-02'],
    ['2028-02-28', '再过两天', '2028-03-01'],
    ['2026-12-22', '不是圣诞节，改平安夜', '2026-12-24'],
    ['2026-12-22', '周日打球，盯到平安夜晚上10点', '2026-12-27'],
    ['2026-12-22', '周日打球，圣诞节早上7点开抢', '2026-12-27'],
  ]) {
    const req = readRequest([{ role: 'user', content }], config, Date.parse(at));
    assert.deepEqual(req.said.date?.options, [date], content);
  }
});

test('月份说不清不推算，不存在的下月日期和缺少打球时段都要追问', async () => {
  for (const content of ['下下个月二号', '上月底最后一天']) {
    assert.equal(readRequest([{ role: 'user', content }], config, now).said.date?.options, undefined);
  }
  const f = chat({ at: Date.parse('2027-01-15') });
  const invalid = await f.say('下个月二十九号 14-16 点，B7、B6、B4两块，捡漏', watch({ date: '2027-03-01' }));
  assert.equal(invalid.text, questions.date);
  const missing = await chat().say('月底最后一天预约B5一片', ['prepareBooking', { ...plan, date: '2026-12-31', courts: ['B5'], courtsNeeded: 1 }]);
  assert.equal(missing.text, questions.window);
});

test('非法公历日和本周已经过去的节日星期不能让模型擅自顺延', async () => {
  for (const [phrase, date] of [['2月30号', '2027-03-02'], ['2027-02-29', '2027-03-01'], ['4月31号', '2027-05-01'],
    ['元旦那周的周一', '2027-12-27']]) {
    const f = chat({ at: Date.parse('2026-12-29T10:00:00+08:00') });
    assert.equal((await f.say(slots.replace('周六', phrase) + '捡漏', watch({ date }))).text, questions.date, phrase);
    assert.equal(f.session()?.draft, undefined);
  }
});

test('月初说下个月的日期、月末、几天后和节日周时核对具体日期，周末要再问', async () => {
  const at = Date.parse('2026-12-01T10:00:00+08:00');
  for (const [phrase, date] of [['下个月的5号', '2027-01-05'], ['下月的二号', '2027-01-02'],
    ['本月最后一天', '2026-12-31'], ['下个月的最后一天', '2027-01-31'], ['下月最后一天', '2027-01-31'],
    ['元旦这周六', '2027-01-02'], ['三天后', '2026-12-04'], ['3天后', '2026-12-04'], ['十天以后', '2026-12-11']]) {
    const text = slots.replace('周六', phrase) + '捡漏';
    const wrong = await chat({ at }).say(text, watch({ date: '2026-12-05' }));
    assert.match(wrong.text ?? '', /^日期请确认/, phrase);
    assert.ok(wrong.text.includes(date), phrase);
    const right = await chat({ at }).say(text, watch({ date }));
    assert.equal(right.params?.date, date, phrase);
    assert.doesNotMatch(right.timing, /日期/, phrase);
  }
  const weekend = await chat({ at }).say(slots.replace('周六', '元旦那周的周末') + '捡漏', watch({ date: '2027-01-02' }));
  assert.match(weekend.text, /日期请确认.*01-02.*01-03/);
});

test('模糊天数不能截取末尾数字作为日期，补充准确日期后正常生成草稿', async () => {
  for (const phrase of ['一两天后', '两三天后', '两三天以后', '再过一两天']) {
    const f = chat();
    const text = slots.replace('周六', phrase) + '捡漏';
    const model = watch({ date: phrase.startsWith('两三') ? '2026-12-25' : '2026-12-24' });
    assert.equal(readRequest([{ role: 'user', content: text }], config, now).said.date?.options, undefined, text);
    assert.deepEqual(await f.say(text, model), { action: 'ask', text: questions.date }, text);
    assert.equal(f.session()?.draft, undefined);
    assert.equal((await f.say('周六', watch())).params.date, plan.date);
  }
  for (const [content, expected] of [['两天后', '2026-12-24'], ['十二天后', '2027-01-03'], ['二十一天后', '2027-01-12']]) {
    assert.deepEqual(readRequest([{ role: 'user', content }], config, now).said.date?.options, [expected], content);
  }
});

test('数字天数区间只追问日期，不能截取最后一天或干扰后续整点时段', async () => {
  for (const phrase of ['2~3天后', '2到3天后', '2、3天后', '2-3天后', '２～３天以后', '再过 2 至 3 天', '两到三天后']) {
    const text = slots.replace('周六', phrase) + '捡漏';
    const f = chat();
    const req = readRequest([{ role: 'user', content: text }], config, now);
    assert.equal(req.said.date?.options, undefined, phrase);
    assert.deepEqual(req.said.window?.options, [plan.window], phrase);
    const model = watch({ date: '2026-12-25' });
    assert.deepEqual(await f.say(text, model), { action: 'ask', text: questions.date }, phrase);
    assert.equal(f.session()?.draft, undefined);
    const reply = await f.say('12月25日', model);
    assert.equal(reply.params.date, '2026-12-25');
    assert.deepEqual(reply.params.window, plan.window);
  }
});

test('旧客户端已有方案后仍由模型处理，条件不全的修改不追问', async () => {
  const f = chat({ stateless: true });
  assert.match((await f.say(slots + '捡漏', watch({ date: '2026-12-27' }))).text, /日期请确认/);
  assert.equal((await f.say('周六', watch({ date: '2026-12-27' }))).params.date, plan.date);
  const reply = await f.say('只改成一块', watch({ courtsNeeded: 1 }));
  assert.deepEqual([reply.action, reply.params.courtsNeeded], ['watch', 1]);
});

test('超长和重复文字不会造成明显的匹配延迟', async () => {
  for (const part of ['周六', '14-16 ', 'B7、', '不要 A1，', '两块', '下午', '1点', '一', '上限 300 ', '26、27', '到', '不要B7 ', 'A1到A9、', '7号场', '除了B7', '14点到16点或']) {
    const started = performance.now();
    await chat().say((part.repeat(800) + '捡漏').slice(-800), watch()).catch(() => {});
    const ms = performance.now() - started;
    assert.ok(ms < 1000, `${part} 用时 ${Math.round(ms)}ms`);
  }
});

test('改口、否定、相对日期、分配和单价均不得反向改写正确草稿', async () => {
  const cases: [string, Record<string, unknown>][] = [
    [slots + '原价上限480，改成350吧，捡漏', { maxPrice: 350 }],
    [slots + '原价480，不对，350才对，捡漏', { maxPrice: 350 }],
    [slots + '原价低于400元，捡漏', { maxPrice: 399.99 }],
    [slots + '原价每块最多200，整单380元封顶，捡漏', { maxPrice: 380 }],
    [slots + '两块合计每小时原价最多200元，捡漏', { maxPrice: 400 }],
    [slots + '350元是卡价，原价上限400，捡漏', { maxPrice: 400 }],
    [slots + '捡漏，盯到明天中午', {}],
    ...[
      ['8到10点，不是上午', '20:00', '22:00'], ['八到十点，不是晚上', '08:00', '10:00'],
      ['20点到晚上10点', '20:00', '22:00'], ['下午2点到16点', '14:00', '16:00'],
      ['不要上午了，改14到16', '14:00', '16:00'],
    ].map(([slot, ...window]): [string, Record<string, unknown>] => [slots.replace('14-16 点', slot) + '捡漏', { window }]),
    ...[['下个月26号', '2027-01-26'], ['明年12月25号', '2027-12-25'], ['明天的后一天', '2026-12-24']]
      .map(([day, date]): [string, Record<string, unknown>] => [slots.replace('周六', day) + '捡漏', { date }]),
    ...['一边一块', '两块，不接受只剩一块', '两块，少一块都不行', '都要'].map((count): [string, Record<string, unknown>] =>
      ['周六14-16点，B7和B6' + count + '，捡漏', { courts: ['B7', 'B6'] }]),
  ];
  for (const [text, patch] of cases) {
    const draft = { ...plan, ...patch };
    const result = await chat().say(text, watch(patch));
    assert.deepEqual(pick(result, Object.keys(draft)), draft, text + ' ' + result.text);
  }
});

test('不能放过错误时段组合、白名单外场地、丢掉的备选、降级或错金额', async () => {
  const cases: [string, Record<string, unknown>][] = [
    ['周六14-16或周日18-20，B7一片', { window: ['18:00', '20:00'], courts: ['B7'], courtsNeeded: 1 }],
    ['周六和周日都没空，改周五14到16，B7一片', { courts: ['B7'], courtsNeeded: 1 }],
    ['周六晚上八点开始，十点结束，B7一片', { window: ['20:00', '21:00'], courts: ['B7'], courtsNeeded: 1 }],
    ['周六14-16，A2 A3 A4 任选两块', { courts: ['A2', 'A3', 'A4', 'B4'] }],
    ['周六14-16，B区随便哪块，两片', { courts: ['B1', 'A1'] }],
    ['周六14-16，拒绝B区，按A9、A5、A1顺序找两片', { courts: ['A1', 'A5', 'A9'] }],
    ['周六14-16，A9、A5、B4按倒序来，订两片', { courts: ['A9', 'A5', 'B4'] }],
    ['周六14-16，B3和B4只能选一块', { courts: ['A1', 'V2'], courtsNeeded: 1 }],
    ['周六14-16，先B7再B6最后B4，要两块', { courts: ['B7', 'B6'] }],
    ['周六14-16，B7和B6都要', { courts: ['B7', 'B6'], courtsNeeded: 1 }],
    ['周六14-16，B7、B6，数量1', { courts: ['B7', 'B6'] }],
    [slots + '原价每块最多200，整单380元封顶', { maxPrice: 480 }],
    [slots + '原价上限480，改成350吧', { maxPrice: 480 }],
    [slots + '原价小于400', { maxPrice: 400 }],
    [slots + '两块合计每小时原价最多200元', { maxPrice: 490 }],
    [slots + '预算两百五', { maxPrice: 480 }],
  ];
  for (const [text, patch] of cases) {
    const f = chat();
    assert.equal((await f.say(text + '，捡漏', watch(patch))).action, 'ask', text);
    assert.equal(f.session()?.draft, undefined);
  }
  const f = chat();
  await f.say('周六14-16，B7一片，捡漏', ['ask', { field: 'action' }]);
  assert.match((await f.say('再加一块B6', watch({ courts: ['B7', 'B6'], courtsNeeded: 1 }))).text, /块数/);
  const g = chat();
  await g.say('周六14-16，B7、B6、B4，捡漏', ['ask', { field: 'courtsNeeded' }]);
  assert.match((await g.say('2个吧', watch({ courtsNeeded: 1 }))).text, /块数/);
});

test('只读问题、否定和引用不能把试算提为任务，明确改口后不能从旧动作出卡', async () => {
  for (const t of ['捡漏规则是什么？', '我想问定时有什么要求？', '我问的是怎么取消捡漏', '先别捡漏', '“定时”是啥意思',
    '捡漏，规则是什么？', '比如，定时', '我只想查，别挂捡漏', '捡漏怎么取消？']) {
    assert.equal((await chat().say(slots + t, ['previewBooking', plan])).action, 'preview', t);
  }
  const f = chat();
  await f.say(slots + '捡漏', ['ask', { field: 'date' }]);
  assert.equal((await f.say('不要捡漏了，周日直接订', watch({ date: '2026-12-27' }))).action, 'ask');
});

test('卡价与实付门槛先询价，报价高时不出建单方案，报价不代表扣款授权', async () => {
  for (const term of ['卡价不超340元才订', '扣卡最多340才订', '整单实付不超过350才订', '整单最多扣350元才订']) {
    const f = chat({ card: 36000 });
    const reply = await f.say(slots + term + '，原价上限400', ['prepareBooking', { ...plan, maxPrice: 400 }], ['previewBooking']);
    assert.equal(f.stats.quote, 1, term);
    assert.deepEqual([reply.action, reply.params.maxPrice], ['preview', 400]);
    assert.doesNotMatch(JSON.stringify(reply), /cardPay|maxCardPayment|confirm/);
  }
});

test('回答不明确可以提示核对，但不得越出用户明确限定的区域', async () => {
  const f = chat();
  const outside = watch({ courts: ['V1', 'A2'] });
  assert.match((await f.say('周六14-16只要B区，两块，捡漏', outside)).text, /场地/);
  assert.equal((await f.say('就按我说的', outside)).action, 'ask');
  for (const stateless of [false, true]) {
    const g = chat({ stateless });
    await g.say(slots + '捡漏', watch());
    assert.equal((await g.say('只允许 B 区', outside)).action, 'ask');
    assert.equal((await g.say('只允许 B 区', watch())).action, 'watch');
  }
});

test('撤销习惯后不再读偏好，转述和问规则不触发，单价不减少偏好块数', async () => {
  const habits = { ...plan, weekendWindow: plan.window as [string, string] };
  for (const message of ['这次别按“老规矩”了，周六', '不用“按老规矩”了，周六', '取消之前所有要求，我重新说，周六', '别再套用之前的偏好，周六']) {
    const f = chat({ habits });
    await f.say('按老规矩捡漏', ['ask', { field: 'date' }]);
    assert.equal((await f.say(message, watch())).action, 'ask', message);
    assert.equal(f.stats.habits, 1, message);
  }
  for (const message of ['按老规矩捡漏周六会选哪些场？', '转述一下，按老规矩订周六']) {
    const f = chat({ habits });
    await f.say(message, watch());
    assert.equal(f.stats.habits, 0);
  }
  const f = chat({ habits });
  await f.say('按老规矩捡漏', ['ask', { field: 'date' }]);
  assert.equal((await f.say('周六，B7、B6和B4，按这个顺序，一块场的卡价最多180元', watch({ courtsNeeded: 1 }))).action, 'ask');
});

test('十一条满长消息的空白、数字、重复场号、日期和标点有界', () => {
  const started = performance.now();
  for (const fragment of ['1月1日' + ' '.repeat(795) + '吧', '周六' + ' '.repeat(796) + '下午',
    '1', '下', '周六', 'B2、', 'A1和', '，', '、', '原价1元，', '的', '14点到16点或']) {
    const content = fragment.repeat(Math.ceil(800 / fragment.length)).slice(0, 800);
    const raw = Array.from({ length: 11 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content }));
    readRequest(raw, config, now);
    preferencePlan(preferenceScope(raw) ?? [content], { courts: ['A1'] });
    readWorkflow(raw);
  }
  assert.ok(performance.now() - started < 2000);
});

test('只排除区域也要生效，修改既有方案和无会话的旧页面都要核对', async () => {
  for (const stateless of [false, true]) {
    const f = chat({ stateless });
    await f.say(slots + '捡漏', watch());
    const refused = await f.say('B 区不选', watch());
    assert.equal(refused.action, 'ask');
    assert.equal(refused.text, questions.courts);
  }
});

test('口语预算追问后，明确写出的整单金额不能被模型放宽', async () => {
  const f = chat();
  const wrong = watch({ maxPrice: 480 });
  assert.match((await f.say(slots + '预算两百五，捡漏', wrong)).text, /上限请确认/);
  const reply = await f.say('原价上限 250 元', wrong);
  assert.equal(reply.params.maxPrice, 250);
});

test('模型自行提出要挂任务时，问规则和转述也只给试算或追问', async () => {
  for (const question of ['我只是想问，捡漏', '捡漏，规则是什么？', '比如，定时']) {
    const result = await chat().say(slots + question, watch());
    assert.ok(result.action === 'preview' || result.action === 'ask', question);
  }
});
