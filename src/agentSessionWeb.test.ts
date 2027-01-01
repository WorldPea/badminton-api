import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { DEFAULT_CONFIG } from './config.ts';
import { sessionId } from './core/session.ts';
import { agentSettings } from './modules/badminton/agent/client.ts';
import { localAnswer } from './modules/badminton/agent/conversation.ts';

const read = (file: string) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');

/** 用页面原有的 api() 发请求，只替换 fetch。secure 为 false 时模拟无法生成随机标识的环境。 */
async function open(secure = true, tasks: unknown[] = [], candidate?: {
  reply: (id: string, messages: unknown, choice?: string) => Promise<unknown>;
  editMaxPrice: (id: string, maxPrice: number) => Promise<unknown>;
}) {
  const elements = new Map();
  const el = (id: string) => {
    if (!elements.has(id)) elements.set(id, {
      checked: false, disabled: false, hidden: false, value: '', dataset: {}, childElementCount: 0,
      classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, querySelectorAll: () => [],
      addEventListener() {}, focus() {}, showModal() {}, close() {},
    });
    return elements.get(id);
  };
  const log: string[] = [];
  const paths: string[] = [];
  const requests: { path: string; headers: Record<string, string>; body: any }[] = [];
  const replies: any[] = [];
  const caps: any[] = [];
  let ids = 0;
  const ctx = vm.createContext({
    ...(secure ? { crypto: { randomUUID: () => `00000000-0000-4000-8000-00000000000${++ids}` } } : {}),
    document: { getElementById: el, createElement: (tagName: string) => ({ tagName }), addEventListener() {}, querySelectorAll: () => [] },
    setInterval() {}, setTimeout() {}, clearTimeout() {}, clearInterval() {}, confirm: () => true,
    async fetch(path: string, options: { headers: Record<string, string>; body?: string } = { headers: {} }) {
      if (path === '/api/state') return new Promise(() => {});
      paths.push(path);
      if (path === '/api/tasks') return { ok: true, json: async () => ({ tasks }) };
      const body = JSON.parse(options.body!);
      if (path === '/api/agent/max-price') {
        caps.push(body);
        await candidate?.editMaxPrice(body.session, body.maxPrice);
        return { ok: true, json: async () => ({ maxPrice: body.maxPrice }) };
      }
      requests.push({ path, headers: { ...options.headers }, body });
      if (path === '/api/agent' && candidate) {
        const result = await candidate.reply(options.headers['X-Agent-Session'], body.messages, body.choice);
        return { ok: true, json: async () => result };
      }
      const reply = path === '/api/task' ? { task: { id: 'task1', ...body, maxPrice: 40000 } } : await replies.shift();
      if (reply instanceof Error) throw reply;
      return reply.error ? { ok: false, status: 400, json: async () => reply } : { ok: true, json: async () => reply };
    },
  });
  const run = (js: string) => vm.runInContext(js, ctx);
  run(read('tasks.js'));
  run(read('app.js'));
  el('mobile').value = '13800000000';
  el('agent-log').appendChild = (line: any) => log.push(line.textContent);
  el('agent-log').replaceChildren = () => { log.length = 0; };
  const choices = el('agent-choices');
  choices.hidden = true;
  choices.children = [];
  choices.appendChild = (button: any) => choices.children.push(button);
  choices.replaceChildren = () => { choices.children = []; };
  el('agent-max').addEventListener = (event: string, cb: () => void) => { el('agent-max')['on' + event] = cb; };
  el('agent-card').hidden = true;
  el('agent-card').reset = () => {
    for (const id of ['agent-auto', 'agent-fast', 'agent-pay']) el(id).checked = false;
    for (const id of ['agent-limit', 'agent-max']) el(id).value = '';
  };
  run(`loadTasks = loadOrders = async () => {};
    state.config = { maxPrice: 50000, cardPay: true, stadiumId: 2158, plan: { windows: [] } };
    state.header = { stadium: { name: '测试馆' } };`);
  run(read('agent.js'));
  paths.length = 0;
  el('agent-open').onclick();
  const send = (text: string, reply?: unknown) => {
    if (!candidate) replies.push(reply);
    el('agent-input').value = text;
    return el('agent-compose').onsubmit({ preventDefault() {} });
  };
  const grant = () => {
    el('agent-auto').checked = el('agent-fast').checked = el('agent-pay').checked = true;
    el('agent-auto').onchange();
    el('agent-limit').value = '220';
  };
  const granted = () => ['agent-auto', 'agent-fast', 'agent-pay'].filter(id => el(id).checked);
  const session = () => requests.at(-1)!.headers['X-Agent-Session'];
  return { el, log, paths, requests, replies, caps, send, grant, granted, session, run, submit: () => el('agent-run').onclick() };
}

const release = {
  action: 'release', stadiumId: 2158, expiresAt: Date.parse('2099-12-17'), timing: '测试时刻',
  params: { date: '2099-12-19', window: ['14:00', '16:00'], courts: ['B7', 'B4'], courtsNeeded: 2, maxPrice: 400, mode: 'release', daysBefore: 2, at: '07:00:00' },
};
const ask = { action: 'ask', text: '哪天？' };
const times = { action: 'ask', text: '请确认早晚', options: [
  { label: '上午 08:00–10:00', text: '08:00–10:00', choiceId: 'batch:0' },
  { label: '晚上 20:00–22:00', text: '20:00–22:00', choiceId: 'batch:1' },
] };

function storage(page: Awaited<ReturnType<typeof open>>, initial = '') {
  page.run(`globalThis.__saved = { 'badminton.agent.state.v1': ${JSON.stringify(initial)} };
    globalThis.sessionStorage = {
      getItem: k => globalThis.__saved[k] || null,
      setItem: (k, v) => { globalThis.__saved[k] = String(v); },
      removeItem: k => { delete globalThis.__saved[k]; },
    };
    globalThis.bookingAgent.onReady();`);
  return () => page.run('globalThis.__saved["badminton.agent.state.v1"] || ""') as string;
}

async function taskView(extra: object, liveStatus?: string) {
  const task = {
    id: 'sample', date: release.params.date, status: 'failed', message: '没抢到', confirm: true,
    plan: { windows: [release.params.window], courts: ['B7'], courtsNeeded: 1 },
    releaseAt: Date.parse('2099-12-17'), finishedAt: Date.now(), maxPrice: 50000, logs: [], ...extra,
  };
  const { run, el, log } = await open(true, [task]);
  if (liveStatus) run(`state.orderLive.set('demo', {order:{status:${JSON.stringify(liveStatus)}}})`);
  run(`state.mode = 'schedule';
    patchHTML = (box, html) => { box.innerHTML = html; };
    renderTasks({ tasks: [${JSON.stringify(task)}] })`);
  await el('agent-tasks').onclick();
  return { html: el('tasks').innerHTML, alert: el('tasks-count').className, canClear: !el('tasks-clear-done').hidden, reply: log.at(-1)! };
}

test('已结束但有在途标记或旧版未知提示时，列表、助手和清理都要求核对', async () => {
  for (const extra of [{ creatingAt: 1 }, { message: '建单结果未知' }, { message: '没拿到结果' }]) {
    const view = await taskView(extra);
    assert.match(view.html, /需立即核对.*?结果未知/s);
    assert.match(view.html, /已核对，移除/);
    if (extra.creatingAt) assert.doesNotMatch(view.html, /请求发出后/);
    assert.match(view.alert, /has-alert/);
    assert.match(view.reply, /建单结果未知/);
    assert.equal(view.canClear, false);
  }
});

test('等待或建单中仍显示进行中，不提前警告结果未知', async () => {
  for (const status of ['waiting', 'running']) {
    const view = await taskView({ status, creatingAt: 1 });
    assert.match(view.html, /进行中.*?不能取消/s);
    assert.doesNotMatch(view.html, /结果未知|data-remove/);
    assert.doesNotMatch(view.alert, /has-alert/);
    assert.match(view.reply, /1 个进行中的任务/);
    assert.doesNotMatch(view.reply, /结果未知/);
    assert.equal(view.canClear, false);
  }
});

test('取消未确认保留重试入口，列表和助手不误报已取消或可能已建单', async () => {
  const view = await taskView({ message: '取消未确认，本次运行已停止。请检查存储后重试取消。' });
  assert.match(view.html, /需立即核对.*取消未确认/s);
  assert.match(view.html, /data-cancel="sample">重试取消/);
  assert.doesNotMatch(view.html, /data-remove|已取消|可能已下单/);
  assert.match(view.alert, /has-alert/);
  assert.match(view.reply, /取消未确认/);
  assert.doesNotMatch(view.reply, /建单结果未知|支付结果未知/);
  assert.equal(view.canClear, false);
});

test('支付未知仅在核实已付或已关闭后解除提醒和移除保护', async () => {
  const task = { status: 'success', creatingAt: 1, orderId: 'demo', paymentUnknown: true };
  for (const live of [undefined, 'UNPAID', 'PAID', 'CLOSED', 'saved-closed']) {
    const saved = live === 'saved-closed';
    const view = await taskView({ ...task, orderClosed: saved }, saved ? undefined : live);
    const pending = !live || live === 'UNPAID';
    assert.equal(view.html.includes('支付结果未知'), pending, live);
    assert.equal(view.html.includes('已核对，移除'), pending, live);
    assert.equal(view.alert.includes('has-alert'), pending, live);
    assert.equal(view.reply.includes('支付结果未知'), pending, live);
    assert.equal(view.canClear, !pending, live);
    if (saved) assert.match(view.html, /已关闭或已退款/);
  }
});

test('重新打开页面后，查单已确认的实付金额不依赖订单缓存，保留超时日志', async () => {
  const task = { status: 'success', orderId: 'demo', paymentUnknown: false,
    message: '查单确认已支付，实付 ¥440', logs: [{ at: 1, text: '储值卡支付待核对（系统超时）' }] };
  for (const cached of [undefined, 'UNPAID']) {
    const view = await taskView(task, cached);
    assert.match(view.html, /查单确认已支付，实付 ¥440/);
    assert.doesNotMatch(view.html, /付款情况不明|储值卡已自动付款|已核对，移除/);
    assert.doesNotMatch(view.reply, /支付结果未知/);
    assert.equal(view.canClear, true);
  }
  assert.match((await taskView(task, 'CLOSED')).html, /已关闭/);
});

test('同一对话沿用一个随机会话标识，只放在请求头，正文仍只有消息', async () => {
  const page = await open();
  await page.send('订场', ask);
  const id = page.session();
  assert.equal(sessionId(id), id, '标识符合服务端格式');
  await page.send('周六', release);
  assert.equal(page.session(), id);
  for (const { path, headers, body } of page.requests) {
    assert.equal(path, '/api/agent');
    assert.equal(headers['Content-Type'], 'application/json');
    assert.deepEqual(Object.keys(body), ['messages']);
    assert.doesNotMatch(JSON.stringify(body), new RegExp(id));
  }
});

test('无法生成随机标识时按旧方式请求，不带会话头', async () => {
  const page = await open(false);
  await page.send('订场', ask);
  assert.deepEqual(page.requests[0], {
    path: '/api/agent', headers: { 'Content-Type': 'application/json' },
    body: { messages: [{ role: 'user', content: '订场' }] },
  });
});

test('新对话和提交方案后换新标识并清空历史', async () => {
  const page = await open();
  await page.send('订场', ask);
  const first = page.session();
  page.el('agent-new').onclick();
  await page.send('定时抢场', release);
  const second = page.session();
  assert.notEqual(second, first);
  assert.equal(page.requests.at(-1)!.body.messages.length, 1);

  await page.submit();
  assert.equal(page.requests.at(-1)!.path, '/api/task');
  assert.equal(page.session(), undefined, '交易接口不接收会话标识');
  await page.send('定时抢场', release);
  assert.ok(page.session() && ![first, second].includes(page.session()));
  assert.equal(page.requests.at(-1)!.body.messages.length, 1);
});

test('切换助手前点新对话撤下未提交卡，清空授权，原提交按钮不再生效', async () => {
  const page = await open();
  await page.send('定时抢场', release);
  const id = page.session();
  page.grant();
  assert.deepEqual(page.granted(), ['agent-auto', 'agent-fast', 'agent-pay']);
  page.el('agent-new').onclick();
  assert.equal(page.el('agent-card').hidden, true);
  assert.deepEqual(page.granted(), []);
  assert.equal(page.el('agent-limit').value, '');
  await page.submit();
  assert.deepEqual(page.paths, ['/api/agent']);
  await page.send('帮我订场', ask);
  assert.notEqual(page.session(), id);
  assert.deepEqual(page.requests.at(-1)!.body.messages, [{ role: 'user', content: '帮我订场' }]);
});

test('提交后没收到有效结果时同样换新标识，不能接着已提交的方案改条件', async () => {
  const page = await open();
  await page.send('立即订场', { ...release, action: 'book', timing: '', params: { ...release.params, mode: undefined },
    inventory: { status: 'available', available: ['B7', 'B4'], selected: ['B7', 'B4'], totalPrice: 40000 } });
  const id = page.session();
  page.replies.push({ error: '建单失败' });
  await page.submit();
  assert.equal(page.requests.at(-1)!.path, '/api/book');
  assert.match(page.log.at(-1)!, /切勿重复建单/);
  await page.send('只改成一块', ask);
  assert.notEqual(page.session(), id);
  assert.equal(page.requests.at(-1)!.body.messages.length, 1);
});

for (const typed of [true, false]) {
  test(`${typed ? '打字' : '快捷按钮'}查询任务后保留方案和填写的上限，建单、极速和扣卡勾选全部清除`, async () => {
    const page = await open();
    await page.send('定时抢场', release);
    const id = page.session();
    page.grant();
    page.el('agent-max').value = '380';
    if (typed) await page.send('查看当前任务', { action: 'tasks' });
    else await page.el('agent-tasks').onclick();

    assert.match(page.log.at(-1)!, /没有等待或运行中的任务/);
    assert.ok(page.log.includes('方案已保留，建单、极速和扣卡授权需重新勾选。'));
    assert.ok(!page.log.some(line => line.includes('已撤下')));
    assert.equal(page.el('agent-card').hidden, false);
    assert.match(page.el('agent-summary').textContent, /B7 › B4/);
    assert.equal(page.el('agent-max').value, '380');
    assert.equal(page.el('agent-limit').value, '');
    assert.deepEqual(page.granted(), []);

    await page.submit();
    const { path, body } = page.requests.at(-1)!;
    assert.equal(path, '/api/task');
    assert.deepEqual([body.confirm, body.fast, body.cardPay, body.maxCardPayment], [false, false, false, undefined]);
    assert.deepEqual([body.courts, body.courtsNeeded, body.maxPrice], [['B7', 'B4'], 2, 380]);
    assert.equal(page.requests[0].headers['X-Agent-Session'], id);
  });
}

test('追问、换方案和请求失败仍撤下旧方案，不沿用授权勾选', async () => {
  for (const reply of [ask, { error: '订场助手暂时不可用。' }, { ...release, params: { ...release.params, courtsNeeded: 1 } }]) {
    const page = await open();
    await page.send('定时抢场', release);
    page.grant();
    await page.send('只改成一块', reply);
    assert.ok(page.log.includes('上一份方案已撤下，未提交。'));
    assert.deepEqual(page.granted(), []);
    assert.equal(page.el('agent-card').hidden, !('params' in reply));
  }
});

test('暂停时撤卡提示只显示一次，后续可继续补条件', async () => {
  const page = await open();
  await page.send('定时抢场', release);
  const withdrawn = '上一份方案已撤下，未提交。';
  await page.send('先别订了', { action: 'ask', text: withdrawn });
  assert.equal(page.log.filter(line => line.includes('撤下')).length, 1);
  assert.ok(page.log.includes(withdrawn));
  assert.ok(page.log.some(line => line.includes('可继续补充条件')));
  assert.equal(page.el('agent-card').hidden, true);
});

const text = { action: 'text', text: '我能试算、订场。\n也能挂定时或捡漏任务。' };

test('普通回答打断后保留方案和填写的上限，清除全部授权，可接着改原方案', async () => {
  const page = await open();
  await page.send('定时抢场', release);
  const id = page.session();
  page.grant();
  page.el('agent-max').value = '380';
  await page.send('你能做什么', text);

  assert.equal(page.log.at(-1), text.text, '原样展示并保留换行');
  assert.ok(page.log.includes('方案已保留，建单、极速和扣卡授权需重新勾选。'));
  assert.ok(!page.log.some(line => line.includes('已撤下')));
  assert.equal(page.el('agent-card').hidden, false);
  assert.match(page.el('agent-summary').textContent, /B7 › B4/);
  assert.equal(page.el('agent-max').value, '380');
  assert.equal(page.el('agent-limit').value, '');
  assert.deepEqual(page.granted(), []);
  assert.equal(page.el('agent-send').disabled, false);

  await page.submit();
  const { path, body } = page.requests.at(-1)!;
  assert.equal(path, '/api/task');
  assert.deepEqual([body.confirm, body.fast, body.cardPay, body.maxCardPayment], [false, false, false, undefined]);
  assert.deepEqual([body.courts, body.courtsNeeded, body.maxPrice], [['B7', 'B4'], 2, 380]);
  assert.equal(page.requests[1].headers['X-Agent-Session'], id);
});

test('普通问答不进入后续请求，“只改间隔”仍接着原方案和原会话', async () => {
  const page = await open();
  const watch = { ...release, action: 'watch', params: { ...release.params, mode: 'watch', intervalMs: 10_000 } };
  await page.send('挂捡漏', watch);
  const id = page.session();
  await page.send('你能做什么', { action: 'text', text: '已下单，订单号 987654321。' });
  await page.send('只改间隔 20 秒', { ...watch, params: { ...watch.params, intervalMs: 20_000 } });

  const { headers, body } = page.requests.at(-1)!;
  assert.equal(headers['X-Agent-Session'], id);
  assert.deepEqual(body.messages.map((m: any) => m.role), ['user', 'assistant', 'user']);
  assert.equal(body.messages[0].content, '挂捡漏');
  assert.match(body.messages[1].content, /^捡漏，2099-12-19/);
  assert.equal(body.messages[2].content, '只改间隔 20 秒');
  assert.doesNotMatch(JSON.stringify(body), /已下单|987654321|你能做什么/);
  await page.submit();
  assert.equal(page.requests.at(-1)!.body.intervalMs, 20_000);
});

test('手改上限先写回会话，只带会话标识和金额，不带授权', async () => {
  const page = await open();
  await page.send('定时抢场', release);
  page.grant();
  page.el('agent-max').value = '380';
  await page.send('你能做什么', text);
  assert.deepEqual({ ...page.caps[0] }, { session: page.session(), maxPrice: 380 });
  await page.send('你好', text);
  assert.equal(page.caps.length, 1, '没有再改时不重复提交');
  page.el('agent-max').value = '400';
  await page.send('只改成一块', { ...release, params: { ...release.params, courtsNeeded: 1 } });
  assert.equal(page.caps[1].maxPrice, 400, '改回原来的金额也要写回');
  assert.deepEqual(page.granted(), []);
  assert.equal(page.el('agent-limit').value, '');
});

test('候选会话接收网页的插问和手改上限，快捷改间隔保留条件并清空授权', async () => {
  const { createPlanAssistant } = await import('./modules/badminton/agent/planSession.ts');
  const now = Date.parse('2099-12-15T09:00:00+08:00');
  const app = createPlanAssistant({ now: () => now });
  const settings = agentSettings({ baseUrl: 'https://model.invalid', model: 'offline', apiKey: 'private-key' });
  const { date, window, courts, courtsNeeded } = release.params;
  const steps = [
    { name: 'planBooking', args: { operation: 'new', mode: 'watch', date, window, courts, courtsNeeded, watchText: '帮我捡漏' } },
  ];
  const requests: unknown[] = [];
  const send: typeof fetch = async (_, init) => {
    requests.push(JSON.parse(String(init?.body)).messages.slice(1));
    const { name, args } = steps.shift() ?? assert.fail('额外的模型请求');
    const call = { id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } };
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [call] } }] });
  };
  let reads = 0;
  const unexpected = async () => { reads++; assert.fail('直接捡漏与只改间隔无需查询场馆'); };
  const page = await open(true, [], {
    reply: (id, messages) => app.reply(id, settings, DEFAULT_CONFIG, messages, {
      send, now, reads: { matrix: unexpected, quote: unexpected },
    }),
    editMaxPrice: (id, price) => app.editMaxPrice(id, DEFAULT_CONFIG, price),
  });
  page.run(`Date.now = () => ${now}`);
  const opening = '2099-12-19 14 到 16 点，按 B7、B4 要两块，帮我捡漏';
  await page.send(opening);
  const id = page.session();
  assert.ok(id);
  assert.equal(sessionId(id), id);
  const summary = page.el('agent-summary').textContent;
  assert.match(summary, /捡漏.*2 块.*B7 › B4.*间隔 10 秒/s);
  page.grant();
  assert.deepEqual(page.granted(), ['agent-auto', 'agent-pay']);
  await page.send('你能做什么');
  assert.equal(page.log.at(-1), localAnswer('capability'));
  assert.equal(page.el('agent-card').hidden, false);
  assert.deepEqual(page.granted(), []);
  assert.equal(page.el('agent-limit').value, '');

  page.grant();
  page.el('agent-max').value = '380';
  await page.send('捡漏间隔改成 15 秒');
  assert.deepEqual(page.requests.map(r => r.headers['X-Agent-Session']), [id, id, id]);
  for (const { body } of page.requests) assert.deepEqual(Object.keys(body), ['messages']);
  assert.deepEqual(page.caps, [{ session: id, maxPrice: 380 }]);
  assert.deepEqual(page.paths, ['/api/agent', '/api/agent', '/api/agent/max-price', '/api/agent']);
  assert.equal(page.el('agent-summary').textContent, summary.replace('间隔 10 秒', '间隔 15 秒'));
  assert.equal(Number(page.el('agent-max').value), 380);
  assert.deepEqual(page.granted(), []);
  assert.equal(page.el('agent-limit').value, '');
  assert.equal(page.el('agent-run').textContent, '挂只探路任务');
  assert.equal(reads, 0);
  assert.deepEqual(requests, [[{ role: 'user', content: opening }]]);
});

test('追问期间的普通问答不丢失追问上下文', async () => {
  const page = await open();
  await page.send('订场', ask);
  await page.send('你能做什么', text);
  assert.equal(page.el('agent-card').hidden, true);
  assert.ok(!page.log.some(line => /方案已保留|已撤下/.test(line)));
  await page.send('周六', release);
  assert.deepEqual(page.requests.at(-1)!.body.messages, [
    { role: 'user', content: '订场' }, { role: 'assistant', content: ask.text }, { role: 'user', content: '周六' },
  ]);
});

test('网页与规划助手联调早晚点选，只发选中项，输入框有字或重复点击都不会误发', async () => {
  const { createPlanAssistant } = await import('./modules/badminton/agent/planSession.ts');
  const now = Date.parse('2099-12-15T09:00:00+08:00');
  const app = createPlanAssistant({ now: () => now });
  const settings = agentSettings({ baseUrl: 'http://localhost', model: 'offline' });
  const { date, window, courtsNeeded } = release.params;
  const plan = { operation: 'new', mode: 'watch', date, window, courts: ['B7', 'B6', 'B4'], courtsNeeded, maxPrice: 400, watchText: '捡漏' };
  let calls = 0;
  const unexpected = async () => assert.fail('不应读取场馆');
  const page = await open(true, [], {
    reply: (id, messages, choice) => app.reply(id, settings, DEFAULT_CONFIG, messages, {
      choice, reads: { matrix: unexpected, quote: unexpected },
      send: async () => {
        // 改期、排除场地和降价都模拟误问日期，检查已确认条件能否保留。
        const first = calls++ === 0;
        const call = { id: 'one', type: 'function', function: {
          name: first ? 'planBooking' : 'ask', arguments: JSON.stringify(first ? plan : { field: 'date' }),
        } };
        return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call] } }] });
      },
    }),
    editMaxPrice: unexpected,
  });
  const saved = storage(page);
  await page.send('周六14到16点，按B7、B6、B4要两块，原价上限400元，帮我捡漏');
  const session = page.session();
  const box = page.el('agent-choices');
  assert.equal(page.el('agent-card').hidden, false);
  page.grant();
  await page.send('改到周日8到10点');
  const old = box.children[1];
  await page.send('你能做什么');
  assert.equal(box.hidden, true);
  await page.send('不要B6');
  await page.send('预算减50元');
  await old.onclick();
  const sent = page.requests.length;
  assert.equal(sent, 5);
  assert.equal(box.hidden, false);
  assert.deepEqual(box.children.map((b: any) => [b.tagName, b.type, b.textContent, 'innerHTML' in b]),
    times.options.map(o => ['button', 'button', o.label, false]));
  assert.doesNotMatch(saved(), /choiceId|"options"/);
  const [am, pm] = box.children;
  page.el('agent-input').value = '我还在输入';
  await am.onclick();
  assert.equal(page.requests.length, sent);
  assert.equal(page.el('agent-input').value, '我还在输入');
  assert.match(page.log.at(-1)!, /未发送/);
  page.el('agent-input').value = '';
  const done = pm.onclick();
  assert.equal(box.hidden, true);
  assert.equal(box.children.length, 0);
  await am.onclick();
  await done;
  await pm.onclick();
  assert.equal(page.requests.length, sent + 1);
  const { body } = page.requests.at(-1)!;
  assert.equal(page.session(), session);
  assert.deepEqual(Object.keys(body).sort(), ['choice', 'messages']);
  assert.match(body.choice, /^[\w:-]{1,64}$/);
  assert.deepEqual(body.messages.at(-1), { role: 'user', content: '20:00–22:00' });
  assert.equal(page.el('agent-card').hidden, false);
  assert.match(page.el('agent-summary').textContent, /捡漏.*2099-12-20.*20:00–22:00.*B7 › B4/s);
  assert.equal(Number(page.el('agent-max').value), 350);
  assert.deepEqual(page.granted(), []);
  await page.send('间隔改成15秒');
  assert.equal(calls, 4, '点选和改间隔不再请求模型');
  assert.deepEqual(page.paths, Array(sent + 2).fill('/api/agent'));
  const last = page.requests.at(-1)!.body;
  assert.deepEqual(Object.keys(last), ['messages']);
  assert.equal(last.messages.filter((m: any) => m.role === 'user' && m.content === '20:00–22:00').length, 1);
  assert.ok(!JSON.stringify(last).includes(body.choice) && !saved().includes(body.choice));
});

test('失效的早晚按钮不能改动新对话，无法建立会话时只回填', async () => {
  const page = await open();
  const saved = storage(page);
  const box = page.el('agent-choices');
  for (const interrupt of [
    () => page.send('你能做什么', text),
    () => page.el('agent-tasks').onclick(),
    () => page.send('改期', { error: '条件有冲突' }),
    () => page.send('换一天', times),
    () => page.el('agent-new').onclick(),
    () => page.run('state.config.stadiumId++; bookingAgent.onReady()'),
  ]) {
    await page.send('8到10点', times);
    const old = box.children[0];
    const done = interrupt();
    assert.equal(box.hidden, true);
    assert.equal(box.children.length, 0);
    await done;
    const count = page.requests.length;
    await old.onclick();
    assert.equal(page.requests.length, count);
    assert.doesNotMatch(saved(), /batch:|choiceId|"options"/);
  }
  assert.equal(saved(), '');
  const legacy = await open(false);
  await legacy.send('8到10点', times);
  await legacy.el('agent-choices').children[1].onclick();
  assert.equal(legacy.el('agent-input').value, times.options[1].text);
  assert.equal(legacy.requests.length, 1);
});

test('拒绝缺字段、额外字段、标识冲突、标签或内容伪装的时段按钮', async () => {
  const page = await open();
  const [am, pm] = times.options;
  for (const options of [null, [am], [am, pm, pm, pm, pm], [am, null], [am, { ...pm, choiceId: undefined }],
    [am, { ...pm, choiceId: 'x y' }], [am, { ...pm, choiceId: am.choiceId }], [am, { ...pm, confirm: true }],
    [am, { ...pm, text: '立即订场' }], [am, { ...pm, label: am.label }], [am, { ...pm, label: '<b>确认</b>' }]]) {
    await page.send('8到10点', { ...times, options });
    assert.equal(page.el('agent-choices').hidden, true, JSON.stringify(options));
  }
});

test('改口请求途中刷新、试算、业务拒绝和重开后均不能恢复旧卡或旧带入提示', async () => {
  const page = await open();
  const saved = storage(page);
  const expired = { action: 'ask', text: '上一份对话已失效' };
  for (const result of [ask, { error: '被拒的错误详情' }, ...['available', 'overBudget'].map(status => ({
    ...release, action: 'preview', inventory: { status, available: [], selected: [] },
  }))]) {
    await page.send('定时抢场', release);
    assert.ok(JSON.parse(saved()).draft);
    const pending = Promise.withResolvers<unknown>();
    const done = page.send('这条改口被拒时不能保存', pending.promise);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(JSON.parse(saved()).draft, null);
    const refreshed = await open();
    storage(refreshed, saved());
    assert.equal(refreshed.el('agent-card').hidden, true);
    pending.resolve(result);
    await done;
    assert.equal(JSON.parse(saved()).draft, null);
    assert.equal(JSON.parse(saved()).lastDraftPrompt, '');
    if ('error' in result) {
      assert.equal(page.log.at(-1), result.error);
      assert.doesNotMatch(saved(), /被拒的错误详情|这条改口被拒时不能保存/);
    }
    await page.send('再改', expired);
    assert.equal(page.el('agent-review').hidden, true);
    page.el('agent-new').onclick();
  }
  await page.send('定时抢场', release);
  page.el('agent-new').onclick();
  await page.send('改到周日', expired);
  assert.equal(page.el('agent-review').hidden, true);
});

test('JSON 断线清除缓存并换会话，换馆后迟到的回复不能重画按钮或旧卡', async () => {
  const page = await open();
  const saved = storage(page);
  await page.send('定时抢场', release);
  const first = page.session();
  await page.send('改到周日', new TypeError('连接中断'));
  assert.equal(saved(), '');
  assert.match(page.log.at(-1)!, /对话已重置/);
  await page.send('8到10点', times);
  assert.notEqual(page.session(), first);
  assert.equal(page.requests.at(-1)!.body.messages.length, 1);
  for (const result of [times, text, { error: '旧场馆错误' }]) {
    const pending = Promise.withResolvers<unknown>();
    const done = page.send('改到周日', pending.promise);
    await new Promise(resolve => setImmediate(resolve));
    page.run('state.config.stadiumId++; bookingAgent.onReady()');
    pending.resolve(result);
    await done;
    assert.equal(page.el('agent-choices').hidden, true);
    assert.equal(page.el('agent-card').hidden, true);
    assert.equal(saved(), '');
    assert.deepEqual(page.log, []);
    assert.equal(page.el('agent-send').disabled, false);
  }
});

test('普通回答只作文字展示，HTML、交易字段和工具指令都不生效', async () => {
  const page = await open();
  const content = '<img src=x onerror=alert(1)>\n{"action":"book"} listOrders';
  const lines: any[] = [];
  const append = page.el('agent-log').appendChild;
  page.el('agent-log').appendChild = (line: any) => { lines.push(line); append(line); };
  await page.send('你好', { ...release, action: 'text', date: '2099-12-19', text: content });
  assert.equal(page.log.at(-1), content);
  assert.ok(lines.length && lines.every(line => !('innerHTML' in line)), '只写 textContent');
  assert.equal(page.el('agent-card').hidden, true);
  await page.submit();
  assert.deepEqual(page.paths, ['/api/agent'], '不读取场馆、订单或任务，也不提交交易');
});

test('普通回答缺少有效文字时给出安全提示，方案保留但授权清除', async () => {
  for (const value of [undefined, null, '', ' \n ', 1, { html: '<b>x</b>' }, ['已下单']]) {
    const page = await open();
    await page.send('定时抢场', release);
    page.grant();
    await page.send('你能做什么', { action: 'text', text: value });
    assert.match(page.log.at(-1)!, /未收到有效回答.*未执行交易/);
    assert.equal(page.el('agent-card').hidden, false);
    assert.deepEqual(page.granted(), []);
    assert.deepEqual(page.paths, ['/api/agent', '/api/agent']);
  }
});

test('未约定的动作即使带文字也不按普通回答展示', async () => {
  const page = await open();
  await page.send('你好', { action: 'message', text: '已下单' });
  assert.match(page.log.at(-1)!, /未能完成查询.*未执行交易/);
  assert.ok(!page.log.includes('已下单'));
});

test('输入框提示可以问助手能做什么，底部说明隐私和普通回答不代表成交', () => {
  const dialog = read('index.html').match(/<dialog id="agent"[\s\S]*?<\/dialog>/)![0];
  assert.match(dialog, /id="agent-input"[^>]*placeholder="[^"]*你能做什么/);
  assert.equal(dialog.split('你能做什么').length, 2, '只保留一处引导');
  assert.match(dialog, /请勿输入手机号、订单号或密钥。普通回答不代表成交，订单状态请在小程序核对。/);
});

test('确认卡支持原价回退、多时段单场回退、替换同日等待任务及一键填入主表单且不带入授权', async () => {
  const waitingTask = {
    id: 'wait-sat-1', date: '2099-12-19', status: 'waiting', mode: 'release',
    plan: { windows: [['14:00', '16:00']], courts: ['B7'], courtsNeeded: 1 },
    releaseAt: Date.parse('2099-12-17'), maxPrice: 50000, logs: [],
  };
  const page = await open(true, [waitingTask]);
  page.run(`patchHTML = (box, html) => { box.innerHTML = html; }; state.tasks = [${JSON.stringify(waitingTask)}]`);
  const multiDraft = {
    action: 'release', stadiumId: 2158, expiresAt: Date.parse('2099-12-17'), timing: '测试多时段',
    params: {
      date: '2099-12-19', window: ['14:00', '16:00'],
      windows: [['14:00', '16:00'], ['16:00', '18:00']],
      zoneFirst: true, courts: ['B7', 'B6'], courtsNeeded: 2, maxPrice: 480,
      mode: 'release', daysBefore: 2, at: '07:00:00',
    },
  };
  await page.send('周末多时段定时抢', multiDraft);
  assert.match(page.el('agent-summary').textContent, /14:00–16:00 › 16:00–18:00/);
  assert.equal(page.el('agent-flex-row').hidden, false);

  // 一键填入主表单：同步参数但主表单不勾选自动建单或扣卡。
  page.el('agent-fill-form').onclick();
  assert.equal(page.run('state.mode'), 'schedule');
  assert.equal(page.el('weekend-plan').checked, true);
  assert.equal(page.el('weekend-pair').checked, true);
  assert.equal(page.el('task-date').value, '2099-12-19');
  assert.equal(page.el('task-max').value, '480');
  assert.equal(page.el('task-confirm').checked, false);
  assert.equal(page.el('card-pay').checked, false);

  // 勾选自动建单、扣卡、无卡价按原价回退、单场回退及替换同日等待任务后提交。
  page.el('agent-auto').checked = true;
  page.el('agent-auto').onchange();
  page.el('agent-pay').checked = true;
  page.el('agent-pay').onchange();
  assert.equal(page.el('agent-allow-full-row').hidden, false);
  page.el('agent-allow-full').checked = true;
  page.el('agent-allow-full').onchange();
  page.el('agent-limit').value = '360';
  page.el('agent-flex').checked = true;
  page.el('agent-flex').onchange();
  assert.equal(page.el('agent-replace-row').hidden, false);
  page.el('agent-replace').checked = true;
  page.el('agent-replace').onchange();

  await page.submit();
  const submitted = page.requests.at(-1)!;
  assert.equal(submitted.path, '/api/task');
  assert.equal(submitted.body.window, undefined, '多时段提交不混带单 window');
  assert.deepEqual(submitted.body.windows, [['14:00', '16:00'], ['16:00', '18:00']]);
  assert.equal(submitted.body.zoneFirst, true);
  assert.equal(submitted.body.allowSingleFallback, true);
  assert.equal(submitted.body.replaceId, 'wait-sat-1');
  assert.equal(submitted.body.cardPay, true);
  assert.equal(submitted.body.allowFullPrice, true);
  assert.equal(submitted.body.maxCardPayment, 360);
});

test('sessionStorage 恢复同馆未过期草稿时清空全部授权，会话过期后可一键带入上份条件', async () => {
  const tab = await open();
  const saved = storage(tab);
  await tab.send('定时抢场', release);
  tab.grant();
  tab.el('agent-max').value = '390';
  tab.el('agent-max').onchange();
  const savedRaw = saved();
  assert.ok(savedRaw);
  assert.doesNotMatch(savedRaw, /220|agent-pay|cardPay/, '不保存扣卡上限或授权勾选');

  // 模拟同一标签页刷新重载
  const reloaded = await open();
  const restored = storage(reloaded, savedRaw);
  assert.equal(JSON.parse(restored()).maxValue, '390');
  assert.equal(reloaded.el('agent-card').hidden, false);
  assert.deepEqual(reloaded.granted(), [], '刷新恢复后授权勾选一律为空');
  assert.equal(reloaded.el('agent-limit').value, '');
  assert.ok(reloaded.log.some((line: string) => /已恢复本页未提交方案/.test(line)));

  // 模拟 30 分钟后服务端返回已失效，页面出现一键带入按钮
  const oldSession = JSON.parse(savedRaw).session;
  await reloaded.send('改到周日', { action: 'ask', text: '上一份对话已失效，请点“新对话”后重新说明订场条件。' });
  assert.equal(reloaded.el('agent-review').hidden, false);
  assert.equal(reloaded.el('agent-review').textContent, '带入上一份条件重新开始');
  reloaded.el('agent-review').onclick();
  assert.match(reloaded.el('agent-input').value, /2099-12-19.*14:00–16:00.*B7、B4.*2 块/);
  assert.match(reloaded.el('agent-input').value, /原价上限 390 元/);
  await reloaded.send(reloaded.el('agent-input').value, release);
  assert.notEqual(reloaded.session(), oldSession, '一键续接开启全新会话标识');
});
