import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { sessionId } from './core/session.ts';

const read = (file: string) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');

/** 用页面原有的 api() 发请求，只替换 fetch。secure 为 false 时模拟无法生成随机标识的环境。 */
async function open(secure = true) {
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
    document: { getElementById: el, createElement: () => ({}), addEventListener() {}, querySelectorAll: () => [] },
    setInterval() {}, setTimeout() {}, clearTimeout() {}, clearInterval() {}, confirm: () => true,
    async fetch(path: string, options: { headers: Record<string, string>; body?: string } = { headers: {} }) {
      if (path === '/api/state') return new Promise(() => {});
      paths.push(path);
      if (path === '/api/tasks') return { ok: true, json: async () => ({ tasks: [] }) };
      const body = JSON.parse(options.body!);
      if (path === '/api/agent/max-price') {
        caps.push(body);
        return { ok: true, json: async () => ({ maxPrice: body.maxPrice }) };
      }
      requests.push({ path, headers: { ...options.headers }, body });
      const reply = path === '/api/task' ? { task: { id: 'task1', ...body, maxPrice: 40000 } } : replies.shift();
      return reply.error ? { ok: false, status: 400, json: async () => reply } : { ok: true, json: async () => reply };
    },
  });
  const run = (js: string) => vm.runInContext(js, ctx);
  run(read('tasks.js'));
  run(read('app.js'));
  el('mobile').value = '13800000000';
  el('agent-log').appendChild = (line: any) => log.push(line.textContent);
  el('agent-log').replaceChildren = () => { log.length = 0; };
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
  const send = (text: string, reply: unknown) => {
    replies.push(reply);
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
  return { el, log, paths, requests, replies, caps, send, grant, granted, session, submit: () => el('agent-run').onclick() };
}

const release = {
  action: 'release', stadiumId: 2158, expiresAt: Date.parse('2099-12-17'), timing: '测试时刻',
  params: { date: '2099-12-19', window: ['14:00', '16:00'], courts: ['B7', 'B4'], courtsNeeded: 2, maxPrice: 400, mode: 'release', daysBefore: 2, at: '07:00:00' },
};
const ask = { action: 'ask', text: '哪天？' };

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
