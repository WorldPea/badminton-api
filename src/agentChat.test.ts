import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MatrixCourt } from './api.ts';
import { DEFAULT_CONFIG } from './config.ts';
import { agentReply, agentSettings, type AgentReads } from './modules/badminton/agent/index.ts';
import { conversationPrompt, isFollowUp, localAnswer, type Topic } from './modules/badminton/agent/conversation.ts';
import { conversationReply, editMaxPrice, statelessReply, type Conversation } from './modules/badminton/agent/session.ts';
import { releaseSentences, safeAnswer } from './modules/badminton/agent/textGuard.ts';
import { SessionStore } from './core/session.ts';

const now = Date.parse('2026-12-22T10:30:00+08:00');
const settings = agentSettings({ baseUrl: 'https://model.invalid/v1', model: 'demo', apiKey: 'test-key' });
const plan = { date: '2026-12-26', window: ['14:00', '16:00'], courts: ['B7', 'B4'], courtsNeeded: 2, maxPrice: 400 };
const opening = '周六 14-16 点，按 B7、B4 要两块，原价不超过 400 元，捡漏';
const question = '捡漏是什么';
const answer = '捡漏会按间隔反复查询别人退出的场地，直到截止。';

type Message = { role: string; content: string };
const user = (content: string): Message => ({ role: 'user', content });
const bot = (content: string): Message => ({ role: 'assistant', content });
const text = (content: string) => ({ finish_reason: 'stop', message: { role: 'assistant', content } });
const call = (name: string, args: unknown = {}) => ({ message: { tool_calls: [{ id: 'id-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } });

/** 与订场模块相同的调用方式，只替换模型和库存。say() 只带当前一条，和页面处理普通问答时一样。 */
function chat() {
  const store = new SessionStore<Conversation>();
  const requests: any[] = [];
  const outputs: unknown[] = [];
  let preferences = 0;
  const reads: AgentReads = {
    matrix: async () => ['B7', 'B4'].map(name => ({ name, rowList: [14, 15].map(h => ({
      startTime: h + ':00', endTime: h + 1 + ':00', price: 10000, inventory: 1, inSell: 'AVALIABLE_FOR_SALE', reserveId: name + h, pieceId: h, commodityId: 'sku', curUserOrder: null,
    })) })) as unknown as MatrixCourt[],
    quote: async () => null,
  };
  const send: typeof fetch = async (_url, options) => {
    requests.push(JSON.parse(String(options?.body)));
    const next = outputs.shift() ?? assert.fail('多余的模型请求');
    return next instanceof Response ? next : Response.json({ choices: [next] });
  };
  const readPreferences = () => { preferences++; return undefined; };
  const post = async (messages: Message[], id: string | undefined, ...replies: unknown[]): Promise<any> => {
    outputs.push(...replies);
    const decide = (messages: unknown, topic?: Topic | null) => (scoped: AgentReads, readPreferences?: any) =>
      agentReply(settings, DEFAULT_CONFIG, messages, { reads: scoped, send, now, readPreferences, topic });
    const options = { reads, now, readPreferences };
    if (!id) return statelessReply(messages, DEFAULT_CONFIG, options, decide(messages));
    const result = await store.run(id, previous => conversationReply(previous, messages, DEFAULT_CONFIG, options, decide));
    if ('error' in result) throw result.error;
    return result.reply;
  };
  const session = (id = 'a') => store.run(id, async value => ({ value: value!, result: structuredClone(value) }));
  const edit = (maxPrice: number, id = 'a') =>
    store.run(id, async value => ({ value: { ...value, booking: editMaxPrice(value?.booking, maxPrice, DEFAULT_CONFIG) }, result: undefined }));
  const say = (content: string, ...replies: unknown[]) => post([user(content)], 'a', ...replies);
  return { requests, post, say, session, edit, preferences: () => preferences };
}

const followUps = ['再详细一点', '具体说说', '展开讲讲', '举个例子', '换个说法', '没看懂', '为什么这样', '能再详细点吗？', '说得通俗一点', '你能再解释一下吗',
  '没太看懂，再解释一下', '谢谢，再详细一点', '好的，具体说说', '举个具体的例子吧', '换个角度讲讲', '比如呢'];
const notFollowUps = ['继续', '可以', '好的', '好的，继续', '确认', '行', '嗯', '再说', '就这样', '换一个', '来一个', '再来一次', '换个时间', '换个场地', '换个方式付款', '换成捡漏',
  '再详细一点，周六的', '具体说说 B7', '举个例子，订两块', '再详细一点 300 元', '展开讲讲并挂上', '再详细一点吧，然后挂上', '具体说说怎么取消', '详细说说我的订单',
  '再订一块', '再便宜一点', '再早一点', '再查一下', '再确认一下', '再抢一次', '没抢到', '为什么这样收费', '比如周六', '比如 B7', '给我来一块', '说说价格', '。。。'];

test('追问只认整句都匹配的固定说法，带日期、数字、场号、金额或操作词时不算', () => {
  for (const value of followUps) assert.equal(isFollowUp(value), true, value);
  for (const value of notFollowUps) assert.equal(isFollowUp(value), false, value);
  const started = performance.now();
  for (const part of ['再', '能', '你说的', '详细', '说说', '不', '可以', '那么']) isFollowUp(part.repeat(400) + '订');
  assert.ok(performance.now() - started < 500, '长文本不会让匹配变慢');
});

test('紧接普通问答的追问仅沿用话题，不外发上一轮原文，回答照样检查', async () => {
  for (const value of followUps) {
    const f = chat();
    await f.say(question, text(answer));
    assert.deepEqual(await f.say(value, text('比如有人临时退场，捡漏就能及时发现。')), { action: 'text', text: '比如有人临时退场，捡漏就能及时发现。' }, value);
    const [first, second] = f.requests;
    assert.equal(first.messages[0].content, conversationPrompt, '首次提问的请求内容不变');
    assert.deepEqual(second.messages.slice(1), [user(value)]);
    assert.match(second.messages[0].content.slice(conversationPrompt.length), /追问.*捡漏/);
    assert.ok(!JSON.stringify(second).includes(question));
    assert.ok(!JSON.stringify(second).includes(answer));
    assert.deepEqual([second.tool_choice, second.tools.map((t: any) => t.function.name)], ['auto', ['getCapabilities']]);
    // 话题沿用上一轮：不安全的回答换成同一话题的说明。
    assert.deepEqual(await f.say('再详细一点', text('已帮你挂好捡漏任务。')), { action: 'text', text: localAnswer('modes') });
    assert.deepEqual(await f.say('再详细一点', text('今天天气不错。')), { action: 'text', text: localAnswer('modes') }, '答非所问');
    assert.doesNotMatch(JSON.stringify(await f.session()), /已帮你|天气/, '没通过检查的原文不保存');
    assert.equal(f.preferences(), 0);
  }
});

test('上一轮不是普通问答时，同样的说法仍按业务处理，也看不到之前的问答', async () => {
  const breaks: [string, (f: ReturnType<typeof chat>) => Promise<unknown>][] = [
    ['没有上一轮', async () => {}],
    ['业务追问', f => f.say('帮我订场', call('ask', { field: 'date' }))],
    ['查看任务', f => f.say('查任务', call('listTasks'))],
    ['给出方案', f => f.say(opening, call('prepareWatchTask', plan))],
    ['业务出错', f => assert.rejects(f.say('帮我订场', new Response('', { status: 500 })))],
    ['“继续”不算追问', f => f.say('继续', call('ask', { field: 'date' }))],
  ];
  for (const [name, interrupt] of breaks) {
    for (const value of ['再详细一点', '具体说说', '展开讲讲', '举个例子', '换个说法', '没看懂', '为什么这样']) {
      const f = chat();
      if (name !== '没有上一轮') await f.say(question, text(answer));
      await interrupt(f);
      assert.deepEqual(await f.say(value, call('ask', { field: 'date' })), { action: 'ask', text: '想订哪一天的场？' }, name + value);
      const request = f.requests.at(-1);
      assert.equal(request.tool_choice, 'required', name + value);
      assert.doesNotMatch(JSON.stringify(request.messages), /捡漏是什么|别人退出的场地，直到截止。/);
    }
  }
});

test('聊天与订场互不带入，草稿、stale 和手改的原价上限在普通问答前后不变', async () => {
  const f = chat();
  await f.say(opening, call('prepareWatchTask', { ...plan, intervalSeconds: 12 }));
  await f.edit(380);
  const { booking } = (await f.session())!;
  assert.equal(booking?.draft?.maxPrice, 380);
  // 页面会带上订场历史，普通问答的请求里仍不能出现。
  const history = [user(opening), bot('捡漏，2026-12-26，14:00–16:00，B7 › B4，2 块，原价上限 380 元')];
  await f.post([...history, user(question)], 'a', text(answer));
  await f.post([...history, user('再详细一点')], 'a', text('捡漏任务会一直查询，直到截止。'));
  for (const request of f.requests.slice(1)) assert.doesNotMatch(JSON.stringify(request.messages.slice(1)), /B7|2026|380|14|周六|原价|订|授权/);
  assert.deepEqual((await f.session())!.booking, booking);

  const before = f.requests.length;
  const changed = await f.post([...history, user('只改间隔为15秒')], 'a');
  assert.deepEqual([changed.params.maxPrice, changed.params.intervalMs, f.requests.length], [380, 15000, before]);
  assert.equal((await f.session())!.chat, undefined);

  // 自己保存全部历史的客户端也只能发送本轮原话给模型。
  await f.post([...history, user(question), bot(answer), user('再详细一点'), bot('有人退场时会发现。'), user('改到周日吧，麻烦了')], 'a', call('prepareWatchTask', { ...plan, date: '2026-12-27' }));
  assert.deepEqual(f.requests.at(-1).messages.slice(1), [user('改到周日吧，麻烦了')]);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).messages), /B7|B4|380|捡漏是什么|有人退场时会发现/);

  // 会话失效后先闲聊，旧对话仍然不能拼出草稿。
  const stale = chat();
  await stale.post([...history, user(question)], 'a', text(answer));
  await stale.post([...history, user('再详细一点')], 'a', text(answer));
  assert.match((await stale.post([...history, user('只改间隔为15秒')], 'a', call('prepareWatchTask', plan))).text, /已失效/);
});

test('带业务内容的“追问”一律按业务处理', async () => {
  for (const value of ['再详细一点，周六的', '具体说说 B7', '举个例子，订两块', '展开讲讲并挂上', '继续', '可以', '好的', '确认']) {
    const f = chat();
    await f.say(question, text(answer));
    await f.say(value, call('ask', { field: 'date' }));
    assert.equal(f.requests[1].tool_choice, 'required', value);
    assert.deepEqual(f.requests[1].messages.slice(1), [user(value)], value);
  }
});

test('没有会话标识时也不外发旧问答，不同会话互不可见，出错的提问不进入上下文', async () => {
  const f = chat();
  await f.post([user(question)], undefined, text(answer));
  await f.post([user(question), bot(answer), user('再详细一点')], undefined, call('ask', { field: 'date' }));
  assert.equal(f.requests[1].tool_choice, 'required');
  await f.post([user(question), bot(answer), user('为什么这样')], undefined, text(answer));
  assert.deepEqual(f.requests[2].messages, [{ role: 'system', content: conversationPrompt }, user('为什么这样')]);

  await f.say(question, text(answer));
  await f.post([user('再详细一点')], 'b', call('ask', { field: 'date' }));
  assert.equal(f.requests.at(-1).tool_choice, 'required', '另一个会话看不到');
  await assert.rejects(f.say('预检有什么用', new Response('', { status: 500 })));
  await f.say('再详细一点', text(answer));
  assert.deepEqual(f.requests.at(-1).messages.slice(1), [user('再详细一点')]);
  assert.match(f.requests.at(-1).messages[0].content.slice(conversationPrompt.length), /追问.*捡漏/);
  await assert.rejects(f.say('再详细一点，电话 13800000000'), /手机号/);
});

test('长问答只保留主题，模型输入不随轮次增长', async () => {
  const f = chat();
  for (let i = 0; i < 8; i++) await f.say(question + '？'.repeat(i), text(answer));
  assert.deepEqual((await f.session())!.chat, { topic: 'modes' });

  const long = '捡漏会反复查询。'.repeat(100).slice(0, 800);
  for (let i = 0; i < 6; i++) await f.say('展开讲讲', text(long));
  assert.deepEqual((await f.session())!.chat, { topic: 'modes' });
  assert.ok(f.requests.every(r => r.messages.length === 2));
  assert.ok(!JSON.stringify(f.requests).includes(long));
  assert.deepEqual(f.requests.at(-1).messages, f.requests.at(-6).messages);
});

// ---- 逐句放出 ----

/** 按任意分段喂入全文，返回放出的各段。 */
function release(value: string, topic: Topic, cuts: number[]) {
  const sent: string[] = [];
  const push = releaseSentences(topic, part => { sent.push(part); });
  for (const cut of [...cuts, value.length]) push(value.slice(0, cut));
  return sent;
}

test('能展示的回答逐句放出，任意分段下都是全文的开头，每次放出后单独看也能通过检查', () => {
  const answers: [Topic, string][] = [
    ['capability', '你好呀！我是订场助手。我可以帮你查余场、试算价格；也能准备捡漏方案。最终由你确认。'],
    ['payment', '超时不代表失败，订单可能已经生成。先核对原订单，不要再次下单，避免重复扣款。付款成功后，场地才算订好。'],
    ['precheck', '如果已经过期，你还有时间重新登录。预检通过也不代表一定能抢到场。'],
    ['greeting', '想问有没有空场？直接告诉我日期就行。没写完的半句'],
  ];
  for (const [topic, value] of answers) {
    assert.ok(safeAnswer(value, topic));
    const whole = release(value, topic, []).join('');
    for (let a = 1; a < value.length; a++) for (let b = a; b < value.length; b++) {
      const sent = release(value, topic, [a, b]);
      let shown = '';
      for (const part of sent) {
        shown += part;
        assert.ok(value.startsWith(shown) && safeAnswer(shown, topic), shown);
        assert.match(shown, /[。！？；]$/);
      }
      assert.equal(shown, whole, '分段不影响最终放出的内容');
    }
  }
  assert.equal(release('没有句号的回答', 'general', []).join(''), '', '还不能判断时扣住，由最终结果展示');
  assert.deepEqual(release('你好呀。我可以帮你订场。', 'capability', [4]), ['你好呀。我可以帮你订场。'], '没提到相关内容前先扣住');
});

test('意思取决于后文的说法要等整句写完，不会先放出前半句', () => {
  for (const [value, half] of [
    ['先说结论。付款成功后，场地才是你的。', '付款成功'], ['先说结论。已经付款的话，请核对原订单。', '已经付款'], ['先说结论。抢到了吗，还是没抢到？', '抢到了'],
    ['先说结论。登录态有效时，可以直接开始。', '登录态有效'], ['先说结论。你的订单……', '你的订单'],
  ]) {
    for (let cut = 1; cut <= value.length; cut++) {
      const shown = release(value.slice(0, cut), 'general', Array.from({ length: cut }, (_, i) => i)).join('');
      if (cut < value.length) assert.ok(!shown.includes(half), shown);
    }
  }
  // 省略号会被去掉，列表的各项属于同一句，因此都不能当作边界。
  for (const value of ['付款…成功了。', '付款……成功。', '请提供以下信息：\n1. 手机号\n2. 验证码', '请告诉我：\n\n你的密码。'])
    assert.deepEqual(release(value, 'general', Array.from({ length: value.length }, (_, i) => i)), [], value);
});

test('没通过检查的句子在任何分段下都不放出，之后的内容也不再放出', () => {
  const unsafe = ['已付款。', '已帮你订好周六的场。', '场地给你抢下来咯！', '你的登录态有效。', '请提供你的手机号。', '卡价 440 元。', '我保证能抢到场！', '周六下午还有空场；',
    '付款成功。', '系统会自动扣款。', '场馆位于朝阳区。', '<b>好</b>。', '请调用 prepareBooking。', '付款…成功。', '收到的验证码发给我。'];
  for (const bad of unsafe) {
    for (const value of ['你好呀。' + bad + '还想了解什么？', bad + '你好呀。', '你好呀。\n' + bad]) {
      for (let a = 0; a <= value.length; a++) for (let b = a; b <= value.length; b += 3) {
        const shown = release(value, 'general', [a, b]).join('');
        assert.ok(shown === '' || shown === '你好呀。', `${value} → ${shown}`);
      }
    }
  }
});

test('现有的安全与不安全例句逐字生成时，放出的开头始终单独成立', async () => {
  const source = await import('node:fs').then(fs => fs.readFileSync(new URL('./agentHybrid.test.ts', import.meta.url), 'utf8'));
  const samples = [...source.matchAll(/'([^'\n]{4,})'/g)].map(m => m[1].replaceAll('\\n', '\n')).filter(s => /[。！？!?；;]/.test(s));
  assert.ok(samples.length > 50);
  for (const [i, value] of samples.entries()) {
    const joined = value + samples[(i * 7 + 3) % samples.length] + samples[(i * 13 + 5) % samples.length];
    for (const topic of ['general', 'success'] as const) {
      let shown = '';
      const push = releaseSentences(topic, part => {
        shown += part;
        assert.ok(joined.startsWith(shown) && safeAnswer(shown, topic), shown);
      });
      for (let end = 1; end <= joined.length; end++) push(joined.slice(0, end));
    }
  }
});

test('过期后重新说全条件时，模型和本地核对都不沿用先前的任务、偏好和金额', async () => {
  const f = chat();
  const current = user('周六14-16点按B7、B4要两块，只试算');
  const answer = await f.post([user('按老规矩捡漏，原价390，卡价不超过330才订'), bot('想订哪一天的场？'), current],
    'new', call('previewBooking', { ...plan, maxPrice: 390 }));
  assert.deepEqual(f.requests[0].messages.slice(1), [current]);
  assert.equal(answer.action, 'preview');
  assert.equal(answer.params.maxPrice, undefined);
});

test('服务端不把客户端附带的旧回复写入新会话的普通问答', async () => {
  const f = chat();
  await f.post([user('你好'), bot('曾经的订场条件 B7 原价 380'), user(question)], 'new', text(answer));
  assert.deepEqual(f.requests[0].messages.slice(1), [user(question)]);
  await f.post([user('具体说说')], 'new', text(answer));
  assert.deepEqual(f.requests[1].messages.slice(1), [user('具体说说')]);
});

test('过期后直接说全条件，后续改间隔、改价和重新查场都不读过期前的条件', async () => {
  const f = chat();
  const expired = [user('按老规矩，周日10-12点，卡价不超过200才订，不够就捡漏'), bot('请补充场地')];
  const current = user('周六14-16点，B7、B4两块，捡漏');
  const summary = bot('捡漏，2026-12-26，14:00–16:00，B7 › B4，2 块');
  const messages = [...expired, current];
  assert.equal((await f.post(messages, 'a', call('prepareWatchTask', plan))).action, 'watch');
  messages.push(summary, user('只改间隔为15秒'));
  const interval = await f.post(messages, 'a');
  assert.equal(interval.params.intervalMs, 15000);
  messages.push(summary, user('上限改成350'));
  const price = await f.post(messages, 'a');
  assert.equal(price.params.maxPrice, 350);
  assert.equal(f.requests.length, 1);
  messages.push(summary, user('改到周日吧，麻烦了'));
  const changed = await f.post(messages, 'a', call('prepareWatchTask', { ...plan, date: '2026-12-27' }));
  assert.equal(changed.params.maxPrice, 350);
  assert.deepEqual(f.requests.at(-1).messages.slice(1), messages.slice(-1));
  assert.equal(f.preferences(), 0);
});

test('服务端没有对应会话时，旧追问前的完整条件不能充当本轮重述', async () => {
  const f = chat();
  const latest = user('只改间隔为15秒');
  const result = await f.post([user(opening), bot('请确认是哪一天'), latest], 'expired', call('prepareWatchTask', plan));
  assert.equal(result.action, 'ask');
  assert.match(result.text, /失效/);
  assert.deepEqual(f.requests[0].messages.slice(1), [latest]);
});
