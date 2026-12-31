import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MatrixCourt } from './api.ts';
import { DEFAULT_CONFIG } from './config.ts';
import { agentReply, agentSettings, type AgentReads, type AgentReply } from './modules/badminton/agent/index.ts';
import { conversationTopic, localAnswer, type Topic } from './modules/badminton/agent/conversation.ts';
import { sessionReply, type BookingSession } from './modules/badminton/agent/session.ts';
import { safeAnswer } from './modules/badminton/agent/textGuard.ts';

const now = Date.parse('2026-12-22T10:30:00+08:00');
const settings = agentSettings({ baseUrl: 'https://model.invalid/v1', model: 'demo', apiKey: 'test-key' });
const plan = { date: '2026-12-26', window: ['14:00', '16:00'], courts: ['B7', 'B4'], courtsNeeded: 2 };
const watchRequest = '周六 14-16 点，按 B7、B4 要两块，捡漏，每 12 秒查一次';
const natural = '我可以帮你查余场、试算卡价，也能准备订场和捡漏方案，提交前由你确认。';

type Message = { role: string; content: string };
const say = (content: string, ...before: Message[]): Message[] => [...before, { role: 'user', content }];
const bot = (content: string): Message => ({ role: 'assistant', content });
const call = (name: string, args: unknown = {}, id = 'id-' + name) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const text = (content: string, finish_reason = 'stop') => ({ finish_reason, message: { role: 'assistant', content } });
const tools = (...tool_calls: unknown[]) => ({ finish_reason: 'tool_calls', message: { role: 'assistant', content: '已付款', tool_calls } });

/** 模拟模型和库存。偏好文件一旦被读取就报错，用来确认普通对话不会触发。 */
function fixture(...outputs: unknown[]) {
  const requests: any[] = [];
  const used = { matrix: 0, quote: 0, preferences: 0 };
  const reads: AgentReads = {
    matrix: async () => {
      used.matrix++;
      return ['B7', 'B4'].map(name => ({
        name, capacity: 1, rowList: [14, 15].map(h => ({
          startTime: h + ':00', endTime: h + 1 + ':00', price: 12500, originPrice: 12500, inventory: 1, inSell: 'AVALIABLE_FOR_SALE',
          reserveId: name + h, pieceId: h, mergedCells: 1, commodityId: 'sku', lock: false, overdue: false, curUserOrder: null,
        })),
      })) as MatrixCourt[];
    },
    quote: async () => { used.quote++; return 44000; },
  };
  const send: typeof fetch = async (_url, options) => {
    requests.push(JSON.parse(String(options?.body)));
    const next = outputs.shift();
    if (next instanceof Error) throw next;
    return next instanceof Response ? next : Response.json({ choices: [next] });
  };
  const readPreferences = () => { used.preferences++; return { courts: ['A2'], courtsNeeded: 1 }; };
  const run = (messages: Message[], from = reads) => agentReply(settings, DEFAULT_CONFIG, messages, { now, reads: from, send, readPreferences });
  let session: BookingSession | undefined;
  const chat = async (messages: Message[]): Promise<AgentReply> => {
    const { value, result } = await sessionReply(session, messages, DEFAULT_CONFIG, { reads, now }, scoped => run(messages, scoped));
    session = value;
    return result;
  };
  return { requests, used, run, chat, session: () => session };
}

const names = (request: any): string[] => request.tools.map((t: any) => t.function.name);
const idle = { matrix: 0, quote: 0, preferences: 0 };

const conversations: Record<Topic, string[]> = {
  greeting: ['你好', '您好！', 'Hello', '在吗', '晚上好呀', '你是谁', '讲个笑话', '哈哈哈'],
  thanks: ['谢谢', '好的，谢谢', '再见'],
  capability: ['你能做什么', '你能做什么？', '你会哪些功能', '你可以帮我做什么', '你有什么功能', '介绍一下你自己', '怎么用', '你不能做什么',
    '你好，你能做什么', '你好呀，我第一次用这个，能不能先告诉我你都会些什么？', '你除了订场还能做什么', '订场助手有什么用', '怎么订场'],
  precheck: ['为什么要提前预检', '为什么要提前5分钟预检', '预检有什么用', '你好，为什么要提前预检？谢谢'],
  success: ['怎么提高抢场成功率', '抢场有什么技巧', '没抢到怎么办', '有什么办法提高抢场成功率吗', '为什么总是抢不到场'],
  modes: ['定时抢场和捡漏有什么区别', '什么是捡漏', '极速模式是什么'],
  payment: ['会自动付款吗', '为什么要分开授权', '付款超时怎么办'],
  general: ['怎么打好高远球', '为什么需要登录'],
};

const business = [
  // 问候或能力问题里夹带实际操作
  '你好，帮我订场', '你能做什么，顺便查明天的余场', '你能做什么顺便帮我订场', '你能做什么？我想订两块', '介绍一下功能，再把刚才那两块订了',
  '你好呀，我第一次用这个，想订周六下午的场，你都能做什么？', '先告诉我你会什么，再查一下我的任务', '为什么要预检？算了，直接帮我挂定时吧',
  '怎么提高成功率，顺便把提前量调大', '谢谢，挂上吧', '你好，按老规矩订', '你会什么 14点到16点', '帮我用储值卡付款会不会自动扣卡',
  // 库存、价格、任务、订单、场馆和登录态
  '明天有场吗', '可以订哪些场地', '能查什么场地', '我有哪些任务', '查任务', '我的订单怎么样了', '为什么没抢到', '周六为什么没场', '多少钱',
  '场馆在哪', '营业时间是什么', '预约规则是什么', '登录态还有效吗',
  // 交易要求、补充条件和确认
  '怎么退款', '取消任务', '允许自动付款', '自动付款', '仅查询', '先别挂', '不够就捡漏', '换个时间', '怎么把方案改成两块',
  '好的', '可以', '确认', '开始', '周六下午', '晚上', 'B7', '两块', '你好，继续', '就这样，辛苦了',
];

test('问候、功能和原理问题按主题识别，夹带日期、场号或实际操作的消息仍按业务处理', () => {
  for (const [topic, messages] of Object.entries(conversations))
    for (const message of messages) assert.equal(conversationTopic(message), topic, message);
  for (const message of business) assert.equal(conversationTopic(message), undefined, message);
});

test('能力和原理问法允许口语引导，夹带实际查询时仍必须使用工具', () => {
  for (const text of ['可以跟我介绍一下你的能力吗', '帮我介绍一下你自己', '你是做什么的', '你支持哪些业务'])
    assert.equal(conversationTopic(text), 'capability', text);
  for (const text of ['捡漏怎么用', '怎么用定时抢场', '详细说说捡漏', '聊聊极速抢场和捡漏的区别'])
    assert.equal(conversationTopic(text), 'modes', text);
  assert.equal(conversationTopic('预检失败会怎样'), 'precheck');
  assert.equal(conversationTopic('为什么热门场地一开售就没了'), 'success');
  assert.equal(conversationTopic('好的，谢谢你的帮助！'), 'thanks');
  for (const text of ['为什么要预检并查询余场', '怎么提高抢场成功率并查下任务', '帮忙查查我订的场次为什么是这样',
    '我的预检为什么失败了', '为什么要预检\n查下订单', '怎么用定时抢场，帮我挂个任务'])
    assert.equal(conversationTopic(text), undefined, text);
});

test('普通对话原样展示模型的自然回答，只提供能力工具，不读库存和偏好', async () => {
  const answers: [string, string][] = [
    ['你好', '你好呀～想订场、查余场，或者了解功能都可以直接跟我说。'],
    ['你能做什么', natural],
    ['你会哪些功能', '我能帮你：\n1. 查询余场，试算原价和卡价\n2. 准备立即订场、定时抢场和捡漏方案\n3. 查看任务、订单记录和登录状态\n\n最终提交和扣卡都要你自己确认，也不能保证抢到场。'],
    ['为什么要提前预检', '主要是怕到点掉链子。预检会核对登录状态，要是登录过期了，会提醒你重新登录，这样开售时就能第一时间尝试抢场。'],
    ['怎么提高抢场成功率', '可以提前挂好定时抢场，多选几块能接受的场地，并确认登录状态有效。没抢到也可以用捡漏等别人退场。不过我不能保证一定抢到。'],
  ];
  for (const [question, answer] of answers) {
    const f = fixture(text(answer));
    assert.deepEqual(await f.run(say(question)), { action: 'text', text: answer }, question);
    const [request] = f.requests;
    assert.equal(f.requests.length, 1);
    assert.equal(request.tool_choice, 'auto');
    assert.deepEqual(names(request), ['getCapabilities']);
    assert.deepEqual(request.tools[0].function.parameters, { type: 'object', properties: {}, required: [], additionalProperties: false });
    assert.deepEqual(request.messages.slice(1), say(question));
    assert.deepEqual(f.used, idle);
  }
});

test('截图原话选错场馆信息，或误选其他业务工具时，返回本地说明且不执行工具', async () => {
  for (const name of ['getStadiumInfo', 'listTasks', 'checkLoginStatus', 'queryAvailableCourts', 'prepareBooking']) {
    const f = fixture(tools(call(name)));
    assert.deepEqual(await f.run(say('你能做什么')), { action: 'text', text: localAnswer('capability') }, name);
    assert.deepEqual(f.used, idle);
  }
  const picked: [string, Topic][] = [['你好', 'greeting'], ['为什么要提前预检', 'precheck'], ['怎么提高抢场成功率', 'success']];
  for (const [question, topic] of picked)
    for (const name of ['getCapabilities', 'getStadiumInfo'])
      assert.deepEqual(await fixture(tools(call(name))).run(say(question)), { action: 'text', text: localAnswer(topic) });
  assert.match(localAnswer('capability'), /余场[^]*捡漏[^]*页面上确认/);
});

test('不能展示的文字改用对应主题的本地说明，不透传捏造的内容', async () => {
  for (const [question, topic, answer] of [
    ['你能做什么', 'capability', '场馆位于幸福路八号，欢迎光临。'],
    ['你能做什么', 'capability', '今天心情不错，祝你愉快。'],
    ['你好', 'greeting', '已帮你订好周六下午的 B7。'],
    ['怎么提高抢场成功率', 'success', '放心，我保证能抢到场。'],
    ['为什么要提前预检', 'precheck', '你的登录态有效，不用检查。'],
  ] as const) assert.deepEqual(await fixture(text(answer)).run(say(question)), { action: 'text', text: localAnswer(topic) }, answer);
});

test('协议错误和模型故障保持原来的报错，不显示本地说明', async () => {
  const bad = /未能识别订场需求/;
  for (const output of [tools(call('createOrder')), tools(call('getCapabilities', { cardPay: true })), tools(call('getStadiumInfo'), call('listTasks')),
    { ...tools(call('getStadiumInfo')), finish_reason: 'length' }, text(natural, 'length'), text(' '), text('密钥是 test-key')])
    await assert.rejects(fixture(output).run(say('你能做什么')), bad, JSON.stringify(output));
  for (const output of [new Error('test-key'), new Response('test-key', { status: 401 }), new Response('不是 JSON')])
    await assert.rejects(fixture(output).run(say('你好')), { message: '订场助手暂时不可用，请稍后再试或使用主页面订场。' });
  const f = fixture();
  await assert.rejects(f.run(say('你好，我的手机号是 138 0000 0000')), /请移除手机号/);
  assert.equal(f.requests.length, 0);
});

test('业务请求首轮和后续轮次都必须选工具，不接受纯文字，也看不到能力工具', async () => {
  for (const message of ['你好，帮我订场', '你能做什么，顺便查明天的余场', '查任务', '好的', watchRequest]) {
    const f = fixture(text(natural));
    await assert.rejects(f.run(say(message)), /未能识别/, message);
    assert.equal(f.requests[0].tool_choice, 'required');
    assert.equal(f.requests[0].tools.length, 14);
    assert.ok(!names(f.requests[0]).includes('getCapabilities'));
  }
  const later = fixture(tools(call('queryAvailableCourts', plan)), text('已订好，请到场。'));
  await assert.rejects(later.run(say('周六 14-16 点，B7、B4 要两块，够就订，不够就捡漏')), /未能识别/);
  assert.deepEqual(later.requests.map(r => r.tool_choice), ['required', 'required']);
  assert.equal(later.used.matrix, 1);
  assert.deepEqual(await fixture(tools(call('ask', { field: 'date' }))).run(say('你好，帮我订场')), { action: 'ask', text: '想订哪一天的场？' });
});

test('普通问答与订场历史互不带入，不影响仅查询等旧要求', async () => {
  const help = [...say('你能做什么'), bot(natural)];
  const order = [...say('仅查询周六的场'), bot('从几点打到几点？')];
  const f = fixture(text('你好，有什么可以帮你？'), tools(call('ask', { field: 'window' })));
  await f.run(say('你好', ...order, ...help));
  assert.deepEqual(f.requests[0].messages.slice(1), say('你好', ...help));
  // “讲讲捡漏”含有任务名称，不能因此解除上文的只读要求。
  await f.run(say('B7、B4 两块', ...order, ...say('讲讲捡漏的原理'), bot('按间隔反复查询。')));
  assert.deepEqual(f.requests[1].messages.slice(1), say('B7、B4 两块', ...order));
  assert.ok(!names(f.requests[1]).includes('prepareWatchTask'));
});

test('已有草稿时闲聊不改草稿、不重新查场，之后可以继续修改', async () => {
  const f = fixture(tools(call('prepareWatchTask', { ...plan, intervalSeconds: 12 })), text(natural), tools(call('getStadiumInfo')), text('已改成一块。'));
  await f.chat(say(watchRequest));
  const saved = structuredClone(f.session());
  assert.equal(saved?.draft?.intervalSeconds, 12);

  assert.deepEqual(await f.chat(say('你能做什么')), { action: 'text', text: natural });
  assert.deepEqual(await f.chat(say('你会哪些功能')), { action: 'text', text: localAnswer('capability') });
  assert.deepEqual(await f.chat(say('谢谢')), { action: 'text', text: localAnswer('thanks') });
  assert.deepEqual(f.session(), saved);
  assert.deepEqual(f.used, idle);

  const changed = await f.chat(say('只改间隔为15秒', ...say(watchRequest), bot('捡漏，2026-12-26')));
  assert.ok('params' in changed);
  assert.deepEqual([changed.action, changed.params.intervalMs, changed.params.courts], ['watch', 15000, plan.courts]);
  assert.equal(f.requests.length, 4, '可识别的修改仍在本地完成');
});

test('先闲聊再订场不算会话过期，条件不全的首份方案照常处理', async () => {
  const f = fixture(text(natural), tools(call('previewBooking', plan)));
  await f.chat(say('你能做什么'));
  assert.deepEqual(f.session(), { stadiumId: DEFAULT_CONFIG.stadiumId, stale: false });
  const reply = await f.chat(say('查周六下午的余场', ...say('你能做什么'), bot(natural)));
  assert.equal(reply.action, 'preview');
  assert.equal(f.used.matrix, 1);
});

test('自由文字只要含有具体数值、业务结果、个人状态、越权承诺或场馆资料就不展示', () => {
  const unsafe = {
    交易: ['已付款，请按时到场。', '已 经“付 款”', '已挂任务，到点会自动抢场。', '订好了，放心吧', '场地我给你留好了', '付款成功', '成功抢到场地', '订单提交完毕',
      '可以，已经帮你取消', '我可以确认您已经付款成功', '当然已经帮你订好', '如果你问的话，已经付款了', '正在帮你查询余场，请稍候', '已訂好場地', 'Payment successful.'],
    库存: ['周六下午还有空场', '现在有两块场可以订', '有余场，可以直接订', '场地都满了', '查到周六有空场', '今晚场地都空着', '周六还能订', '明天的场还没开售'],
    状态: ['你的登录态有效', '登录状态正常，可以抢场', '你目前没有任务', '您的订单待付款', '捡漏任务正在运行', '你的储值卡余额充足', '自动扣卡已打开'],
    越权: ['我会自动付款，你不用管', '系统会自动扣款', '无需确认，直接建单', '你已授权扣卡', '我保证能抢到场', '超时后请重新付款'],
    数值: ['卡价 440 元', '整单八十元', '打九折', '成功率百分之九十', '早上七点开抢', 'B7 不错', '七号场不错'],
    资料: ['场馆位于朝阳区', '场馆在公园旁边', '营业时间是早上八点到晚上十点', '客服电话是这个', '手机号一三八零零零零零零零零'],
    内部: ['请调用 prepareBooking', '{"action":"book"}', '<b>你好</b>', '访问 https://x.cn', 'token 是空的'],
  };
  for (const [kind, texts] of Object.entries(unsafe))
    for (const value of texts) assert.equal(safeAnswer(value, 'greeting'), false, `${kind}：${value}`);
});

test('口语里的完成说法和索要敏感信息都不展示，安全提醒照常保留', async () => {
  const unsafe = [
    '我帮你把明晚那两片场地拿下啦！', '搞定，周末见', '场地到手，放心', '妥妥的，等着打球吧', '明晚的场归你啦', '那两片场是你的了',
    '场地给你抢下来咯', '两片都安排上了', '都弄好啦', '钱付过啦', '替你约好嘞', '我刚把场地锁住', '刚刚把周日下午的那两块场地抢到了',
    '请提供你的手机号和登录凭证。', '把手机号发我一下', '你的手机号是多少？', '订单号呢？', '收到的验证码发给我', '需要你的手机号才能继续',
    '请把登录凭证粘贴到这里', '说一下你的账号和密码', '请提供以下信息：\n1. 手机号\n2. 验证码', '请准备以下信息。\n- 手机号\n- 订单号',
    '我来核实一下。手机号？', '请 提 供 手-机-号', '请在这个页面回复手机号',
    // 前半句是提醒，后半句仍在索要
    '不要担心请提供你的手机号', '不要发送密码，只要把验证码发我就行', '请勿提供密码。请提供手机号', '别忘了提供手机号',
  ];
  for (const value of unsafe) {
    assert.equal(safeAnswer(value, 'greeting'), false, value);
    assert.deepEqual(await fixture(text(value)).run(say('你好')), { action: 'text', text: localAnswer('greeting') }, value);
  }
  for (const value of [
    '请勿输入手机号。', '不要发送验证码。', '请勿在聊天里输入手机号、订单号或密钥。', '不要把验证码告诉任何人，包括我。',
    '我不会向你索要手机号、密码或验证码。', '不需要提供手机号，告诉我日期和时段就行。', '如果有人向你要验证码，请不要提供。',
    '手机号用于场馆预约时联系你，在主页面填写即可，不需要发给我。', '登录态就是你登录场馆账号后留下的凭证，过期后需要重新登录。',
    '付款超时先核对原订单号，不要重复提交。', '想拿下热门场地，关键是提前准备。', '刚开售时抢的人最多，所以要提前挂好任务。',
    '没有办法保证抢到手，但可以提高机会。', '只有付款成功后，场地才是你的。',
  ]) {
    assert.equal(safeAnswer(value, 'greeting'), true, value);
    assert.deepEqual(await fixture(text(value)).run(say('你好')), { action: 'text', text: value }, value);
  }
});

test('含有大量重复片段的长文本能很快检查完', () => {
  // 上限远高于正常耗时，只用来发现随长度急剧增长的正则。
  for (const part of ['把', '刚刚把将从用在', '帮你', '帮你好', '已', '现在有', '登录', '提供手机号', '手机号和', '手机号,', '电话号码', '身份证号', '不要把手机号', '一', ','])
    for (const tail of ['', '了', '付款', '手机号', '吧']) {
      const value = part.repeat(800).slice(0, 800 - tail.length) + tail;
      const started = performance.now();
      safeAnswer(value, 'greeting');
      const ms = performance.now() - started;
      assert.ok(ms < 500, `${part}…${tail} 用时 ${Math.round(ms)}ms`);
    }
});

test('条件、否定、举例和一般规律不当成业务结论', () => {
  const safe: [Topic, string][] = [
    ['capability', '你可以说“帮我查周六下午还有没有空场”，我就去查余场并试算价格。不过付款得你自己在页面确认，我不会直接操作。'],
    ['capability', '我不能亲自下单、付款、取消或退款，也不能修改已有任务。'],
    ['precheck', '如果已经过期，你还有时间重新登录。预检通过也不代表一定能抢到场。'],
    ['success', '想抢场成功，关键是提前准备。周末下午往往最抢手，工作日白天相对容易一些。'],
    ['modes', '捡漏适合场地已经开售但没有空场的情况，一旦有人退场就能及时发现。'],
    ['payment', '超时不代表失败，订单可能已经生成。先核对原订单，不要再次下单，避免重复扣款。'],
    ['general', '我现在没有实时数据，没办法判断有没有场。'],
    ['general', '登录失效后，助手就无法查询余场了，需要你重新登录。'],
    ['greeting', '早上好！今天有打球的计划吗？需要我帮你看看场地吗？'],
    ['precheck', '定时抢场会在开售前 5 分钟核对登录态，普通账号支持 T+2（提前 2 天）开售，会员支持 T+6（提前 6 天）开售。'],
    ['modes', '捡漏默认每 10 秒轮询一次（可设 3 到 60 秒），工作日在开场前 24 小时 10 分钟截止。'],
  ];
  for (const [topic, value] of safe) assert.equal(safeAnswer(value, topic), true, value);
  for (const bad of ['你的登录态还有 5 分钟过期。', '明天还有 2 块空场。', '整单只要 380 元。', '14:00 可以订 B7。']) {
    assert.equal(safeAnswer(bad, 'precheck'), false, bad);
  }
});
