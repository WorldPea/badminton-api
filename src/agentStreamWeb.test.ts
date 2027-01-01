import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import vm from 'node:vm';

const read = (file: string) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
const encoder = new TextEncoder();
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
/** 等页面处理完已经收到的内容。 */
const tick = () => sleep(2);

type Call = {
  path: string; headers: Record<string, string>; body: any; signal?: AbortSignal;
  /** 服务端发出事件。bytes 逐字节发送。 */
  emit: (event: string, data: unknown) => void; bytes: (text: string) => Promise<void>;
  end: () => void; fail: () => void;
};

/** 加载真实页面脚本。流式接口由测试控制每一段，reply 指定时直接返回该响应。 */
async function open(html: string, scripts: string[], { legacy = false, setup = '' } = {}) {
  const elements = new Map<string, any>();
  const element = (attrs = '') => {
    const listeners = new Map<string, ((...args: any[]) => void)[]>();
    return {
      checked: false, disabled: /\bdisabled\b/.test(attrs), hidden: /\bhidden\b/.test(attrs), value: '', textContent: '', dataset: {}, children: [] as any[],
      style: {} as Record<string, string>, scrollHeight: 0, scrollTop: 0, clientHeight: 0,
      get childElementCount(): number { return this.children.length; },
      classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, querySelectorAll: () => [],
      addEventListener(type: string, fn: (...args: any[]) => void) { (listeners.get(type) ?? listeners.set(type, []).get(type)!).push(fn); },
      dispatch(type: string) { for (const fn of listeners.get(type) ?? []) fn(); },
      showModal() {}, close() {}, scrollIntoView() {},
      focused: 0, focus() { this.focused++; },
      appendChild(child: any) { this.children.push(child); },
      replaceChildren() { this.children = []; },
      set innerHTML(value: string) { if (/回复|<b>/.test(value)) throw new Error('只能展示纯文本'); },
    };
  };
  for (const [, id, attrs] of read(html).matchAll(/\bid="([^"]+)"([^>]*)>/g)) elements.set(id, element(attrs));
  const el = (id: string) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const calls: Call[] = [];
  const replies: (Response | Error | (() => Promise<Response>))[] = [];
  const stops: ((reply: Response) => void)[] = [];
  const waits: (() => void)[] = [];
  let ids = 0;
  const ctx = vm.createContext({
    crypto: { randomUUID: () => `00000000-0000-4000-8000-00000000000${++ids}` },
    document: { getElementById: el, createElement: () => element(), addEventListener() {}, querySelectorAll: () => [] },
    location: { search: '' }, URLSearchParams, setInterval() {}, clearTimeout() {}, clearInterval() {}, confirm: () => true,
    setTimeout(run: () => void, ms: number) { if (ms === 3000) waits.push(run); },
    ...(legacy ? {} : { Response, TextDecoder, AbortController }),
    async fetch(path: string, options: any = {}) {
      if (path === '/api/modules') return Response.json({ modules: [{ id: 'knowledge', name: '笔记助手' }] });
      if (path === '/api/state') return never();
      if (path === '/api/tasks') return Response.json({ tasks: [] });
      const body = JSON.parse(options.body);
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const source = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
      const call: Call = {
        path, headers: { ...options.headers }, body, signal: options.signal,
        emit: (event, data) => controller.enqueue(encoder.encode(frame(event, data))),
        async bytes(text) { for (const byte of encoder.encode(text)) { controller.enqueue(new Uint8Array([byte])); await null; } },
        end: () => controller.close(), fail: () => controller.error(new TypeError('network error')),
      };
      calls.push(call);
      if (path === '/api/agent/stop') return new Promise<Response>(resolve => { stops.push(resolve); });
      const next = replies.shift();
      if (next instanceof Error) throw next;
      if (next) return typeof next === 'function' ? next() : next;
      options.signal?.addEventListener('abort', () => controller.error(options.signal.reason));
      return new Response(source, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
    },
  });
  for (const script of scripts) {
    await vm.runInContext(read(script), ctx);
    if (script === 'app.js' && setup) vm.runInContext(setup, ctx);
  }
  return { el, calls, replies, stops, waits };
}
const never = () => new Promise<never>(() => {});

const release = {
  action: 'release', stadiumId: 2158, expiresAt: Date.parse('2099-12-17'), timing: '测试时刻',
  params: { date: '2099-12-19', window: ['14:00', '16:00'], courts: ['B7', 'B4'], courtsNeeded: 2, maxPrice: 400, mode: 'release', daysBefore: 2, at: '07:00:00' },
};
const chatReply = { action: 'text', text: '捡漏会反复查询。直到截止。' };
const slots = { action: 'ask', text: '请确认早晚', options: [
  { label: '上午 08:00–10:00', text: '08:00–10:00', choiceId: 'w:0' },
  { label: '晚上 20:00–22:00', text: '20:00–22:00', choiceId: 'w:1' },
] };

async function booking(options: { legacy?: boolean } = {}) {
  const page = await open('index.html', ['tasks.js', 'app.js', 'stream.js', 'agent.js'], { ...options, setup: `
    loadTasks = loadOrders = async () => {};
    state.config = { maxPrice: 50000, cardPay: true, stadiumId: 2158, plan: { windows: [] } };
    state.header = { stadium: { name: '测试馆' } };` });
  const { el, calls } = page;
  el('mobile').value = '13800000000';
  el('agent-card').reset = () => {
    for (const id of ['agent-auto', 'agent-fast', 'agent-pay']) el(id).checked = false;
    for (const id of ['agent-limit', 'agent-max']) el(id).value = '';
  };
  el('agent-open').onclick();
  const log = () => el('agent-log').children.map((line: any) => line.textContent);
  const last = () => calls.findLast(call => call.path === '/api/agent')!;
  const session = () => last().headers['X-Agent-Session'];
  /** 只发送，不等结果。 */
  const start = async (text: string) => {
    el('agent-input').value = text;
    const done: Promise<void> = el('agent-compose').onsubmit({ preventDefault() {} });
    await tick();
    return { done, call: last() };
  };
  const send = async (text: string, reply: unknown) => {
    const { done, call } = await start(text);
    call.emit('progress', { stage: 'accepted' });
    call.emit('result', reply);
    await done;
  };
  /** 准备好一份方案，并勾选全部授权。 */
  const prepared = async () => {
    await send('定时抢场', release);
    for (const id of ['agent-auto', 'agent-fast', 'agent-pay']) el(id).checked = true;
    el('agent-limit').value = '220';
  };
  const granted = () => ['agent-auto', 'agent-fast', 'agent-pay'].filter(id => el(id).checked);
  const idle = () => {
    assert.deepEqual([el('agent-stop').hidden, el('agent-send').hidden, el('agent-send').disabled, el('agent-live').hidden, el('agent-live').textContent],
      [true, false, false, true, ''], '页面已恢复可输入');
    assert.doesNotMatch(el('agent-progress').textContent ?? '', /正在/);
  };
  return { ...page, log, last, session, start, send, prepared, granted, idle };
}

test('流式请求与 JSON 回退都只在点选时携带本批次标识，普通消息和历史不带选项', async () => {
  for (const fallback of [false, true]) {
    const page = await booking();
    if (fallback) {
      page.replies.push(Response.json(slots), Response.json(release));
      await (await page.start('8到10点')).done;
    } else await page.send('8到10点', slots);
    const first = page.last();
    assert.deepEqual(Object.keys(first.body), ['messages']);
    const box = page.el('agent-choices');
    const [am, pm] = box.children;
    const done = pm.onclick();
    assert.equal(box.hidden, true);
    await am.onclick();
    await tick();
    assert.equal(page.calls.length, 2);
    const selection = page.last();
    assert.equal(selection.headers['X-Agent-Session'], first.headers['X-Agent-Session']);
    assert.deepEqual(selection.body, { messages: [...first.body.messages, { role: 'assistant', content: slots.text },
      { role: 'user', content: slots.options[1].text }], choice: 'w:1' });
    if (!fallback) selection.emit('result', release);
    await done;
    assert.equal(page.el('agent-card').hidden, false);
    await page.send('你能做什么', chatReply);
    assert.doesNotMatch(JSON.stringify(page.last().body), /choice|w:1|options/);
    page.idle();
  }
});

test('点选途中确认停止后保留会话，不重画按钮或重放选中文字', async () => {
  const page = await booking();
  await page.send('8到10点', slots);
  const id = page.session();
  const box = page.el('agent-choices');
  const button = box.children[1];
  const done = button.onclick();
  await tick();
  page.last().emit('progress', { stage: 'accepted' });
  await tick();
  page.el('agent-stop').onclick();
  page.stops[0](Response.json({ stopped: true }));
  await done;
  await button.onclick();
  assert.equal(box.hidden, true);
  assert.equal(box.children.length, 0);
  assert.equal(page.calls.filter(c => c.path === '/api/agent').length, 2);
  await page.send('上午', release);
  assert.equal(page.session(), id);
  assert.deepEqual(page.last().body.messages.map((m: any) => m.content), ['8到10点', slots.text, '上午']);
  page.idle();
});

test('边生成边显示，完成后只留下最终结果，读屏只在完成时朗读一次', async () => {
  const html = read('index.html');
  assert.match(html, /id="agent-log" role="log"[^>]*><\/div>[\s\S]*?id="agent-live" aria-hidden="true" hidden/);
  const page = await booking();
  const { done, call } = await page.start('捡漏是什么');
  const live = page.el('agent-live');
  assert.deepEqual(Object.keys(call.headers).sort(), ['Accept', 'Content-Type', 'X-Agent-Session']);
  assert.match(call.headers.Accept, /text\/event-stream/);
  assert.deepEqual(Object.keys(call.body), ['messages']);
  assert.deepEqual([page.el('agent-stop').hidden, page.el('agent-send').hidden, live.hidden], [false, true, true]);
  const progress = () => page.el('agent-progress').textContent;
  for (const [stage, text] of [['accepted', /解析/], ['model', /模型/], ['inventory', /场次/], ['quote', /卡价/], ['以后新增的阶段', /卡价/]] as const) {
    call.emit('progress', { stage });
    await tick();
    assert.match(progress(), text);
  }
  // 逐字节到达，多字节字符和事件都会被切开。
  await call.bytes(frame('delta', { text: '<b>回复</b>捡漏会反复查询。' }) + frame('delta', { text: '\n🏸直到' }));
  await tick();
  assert.deepEqual([live.textContent, live.hidden], ['<b>回复</b>捡漏会反复查询。\n🏸直到', false]);
  assert.deepEqual(page.log(), ['捡漏是什么'], '生成中的文字不写入读屏区域');
  // 最终结果与已显示的文字不同时，整段替换。
  call.emit('result', { action: 'text', text: '本地说明' });
  await done;
  assert.deepEqual(page.log(), ['捡漏是什么', '本地说明']);
  page.idle();
});

test('方案只在最终结果后出现，授权仍需重新勾选', async () => {
  const page = await booking();
  const { done, call } = await page.start('定时抢场');
  call.emit('progress', { stage: 'model' });
  await tick();
  assert.equal(page.el('agent-card').hidden, true);
  call.emit('result', release);
  await done;
  assert.equal(page.el('agent-card').hidden, false);
  assert.deepEqual(page.granted(), []);
  page.idle();
});

test('服务端确认停住后恢复原方案并清空授权，会话和历史都不变', async () => {
  const page = await booking();
  await page.prepared();
  const id = page.session();
  const history = page.last().body.messages.length + 1;
  const { done, call } = await page.start('捡漏是什么');
  call.emit('progress', { stage: 'accepted' });
  call.emit('delta', { text: '捡漏会反复查询。' });
  await tick();
  page.el('agent-stop').onclick();
  page.el('agent-stop').onclick();
  await tick();
  assert.equal(page.el('agent-stop').disabled, true);
  assert.deepEqual(page.calls.filter(c => c.path === '/api/agent/stop').map(c => c.body), [{ session: id }], '重复点击只发一次');
  // 等待确认期间到达的文字不再显示。
  call.emit('delta', { text: '迟到的文字。' });
  call.end();
  await tick();
  page.stops[0](Response.json({ stopped: true }));
  await done;
  assert.deepEqual(page.log().slice(-4), ['捡漏是什么', '捡漏会反复查询。（未完成）', '方案已保留，建单、极速和扣卡授权需重新勾选。', '已停止。']);
  assert.equal(call.signal!.aborted, true);
  assert.deepEqual([page.el('agent-card').hidden, page.el('agent-max').value, page.granted()], [false, 400, []]);
  page.idle();
  await page.start('改到周日');
  assert.equal(page.session(), id);
  assert.equal(page.last().body.messages.length, history + 1, '停止的问答不进入历史');
});

test('停止时服务端已经处理完，则照常收下最终结果', async () => {
  const page = await booking();
  await page.prepared();
  const id = page.session();
  const { done, call } = await page.start('只改成一块');
  call.emit('progress', { stage: 'accepted' });
  await tick();
  page.el('agent-stop').onclick();
  await tick();
  page.stops[0](Response.json({ stopped: false }));
  await tick();
  assert.equal(call.signal!.aborted, false);
  call.emit('result', { ...release, params: { ...release.params, courtsNeeded: 1 } });
  await done;
  assert.equal(page.el('agent-card').hidden, false);
  assert.match(page.el('agent-summary').textContent, /1 ?块/);
  assert.doesNotMatch(page.log().join('\n'), /已停止/);
  page.idle();
  await page.start('改到周日');
  assert.equal(page.session(), id);
});

test('无法确认是否停住时更换会话并撤下方案，不沿用可能已经改过的草稿', async () => {
  const cases: [string, (page: Awaited<ReturnType<typeof booking>>) => void][] = [
    ['停止请求失败', page => page.stops[0](Response.json({ error: '没有这个接口' }, { status: 404 }))],
    ['三秒没有答复', page => page.waits.at(-1)!()],
  ];
  for (const [name, settle] of cases) {
    const page = await booking();
    await page.prepared();
    const id = page.session();
    const { done, call } = await page.start('只改成一块');
    call.emit('progress', { stage: 'accepted' });
    await tick();
    page.el('agent-stop').onclick();
    await tick();
    settle(page);
    await done;
    assert.equal(call.signal!.aborted, true, name);
    assert.match(page.log().at(-1)!, /已停止，但未能确认.*对话已重置/, name);
    assert.equal(page.el('agent-card').hidden, true, name);
    page.idle();
    await page.start('改到周日');
    assert.notEqual(page.session(), id, name);
    assert.equal(page.last().body.messages.length, 1, name);
  }

  // 服务端还没有开始回复时直接断开，同样更换会话。
  const page = await booking();
  await page.prepared();
  const id = page.session();
  const { done } = await page.start('只改成一块');
  page.el('agent-stop').onclick();
  await done;
  assert.equal(page.stops.length, 0);
  page.idle();
  await page.start('改到周日');
  assert.notEqual(page.session(), id);
});

test('网络断开、回复不完整或无法识别时明确提示并更换会话，页面不会停在正在生成', async () => {
  const cut: [string, (call: Call) => void][] = [
    ['提前结束', call => call.end()], ['连接中断', call => call.fail()],
    ['事件不完整', call => { call.bytes('event: result\ndata: {"action":"te').then(call.end); }],
    ['内容损坏', call => { call.bytes('event: result\ndata: {坏}\n\n'); }],
  ];
  for (const [name, action] of cut) {
    const page = await booking();
    await page.prepared();
    const id = page.session();
    const { done, call } = await page.start('捡漏是什么');
    call.emit('delta', { text: '捡漏会反复查询。' });
    await tick();
    action(call);
    await done;
    assert.match(page.log().at(-1)!, /连接中断，没有收到完整回复。本次对话已重置/, name);
    assert.doesNotMatch(page.log().join('\n'), /捡漏会反复查询/, name);
    assert.equal(page.el('agent-card').hidden, true, name);
    page.idle();
    await page.start('改到周日');
    assert.notEqual(page.session(), id, name);
  }
  for (const [reply, message] of [[new TypeError('Failed to fetch'), /请检查服务和网络/], [new Response('<b>回复</b>', { headers: { 'Content-Type': 'text/html' } }), /无法识别/]] as const) {
    const page = await booking();
    page.replies.push(reply);
    await (await page.start('捡漏是什么')).done;
    assert.match(page.log().at(-1)!, message);
    page.idle();
  }
});

test('服务端明确返回的错误照原样提示，会话不变，没重启的旧服务返回 JSON 也能用', async () => {
  const page = await booking();
  await page.send('捡漏是什么', chatReply);
  const id = page.session();
  const { done, call } = await page.start('捡漏是什么');
  call.emit('error', { error: '模型暂时不可用', status: 400 });
  await done;
  assert.equal(page.log().at(-1), '模型暂时不可用');
  page.replies.push(Response.json({ error: '请简化问题' }, { status: 400 }), Response.json(chatReply));
  await (await page.start('捡漏是什么')).done;
  assert.equal(page.log().at(-1), '请简化问题');
  await (await page.start('捡漏是什么')).done;
  assert.equal(page.log().at(-1), chatReply.text);
  assert.equal(page.session(), id);
  page.idle();
});

test('旧浏览器不能读取流时，发出和原来一样的 JSON 请求，不显示停止按钮', async () => {
  const page = await booking({ legacy: true });
  let reply = (_: Response) => {};
  page.replies.push(() => new Promise(resolve => { reply = resolve; }));
  const { done, call } = await page.start('捡漏是什么');
  assert.deepEqual(Object.keys(call.headers).sort(), ['Content-Type', 'X-Agent-Session']);
  assert.equal(call.signal, undefined);
  assert.equal(page.el('agent-stop').hidden, true);
  reply(Response.json(chatReply));
  await done;
  assert.equal(page.log().at(-1), chatReply.text);
  page.idle();
});

test('挂任务和建单提交过程中没有停止按钮，点击也不起作用', async () => {
  const page = await booking();
  await page.prepared();
  let reply = (_: Response) => {};
  page.replies.push(() => new Promise(resolve => { reply = resolve; }));
  const done = page.el('agent-run').onclick();
  await tick();
  const call = page.calls.at(-1)!;
  assert.equal(call.path, '/api/task');
  assert.equal(call.signal, undefined, '提交请求不能被页面取消');
  assert.equal(page.el('agent-stop').hidden, true);
  page.el('agent-stop').onclick();
  await tick();
  assert.equal(page.calls.at(-1), call, '没有发出停止请求');
  reply(Response.json({ task: { id: 'task1', ...call.body, maxPrice: 40000 } }));
  await done;
});

async function assistant(options: { legacy?: boolean } = {}) {
  const page = await open('assistant.html', ['stream.js', 'assistant.js'], options);
  await tick();
  const { el, calls } = page;
  const start = async (text: string) => {
    el('assistant-input').value = text;
    const done: Promise<void> = el('assistant-form').onsubmit({ preventDefault() {} });
    await tick();
    return { done, call: calls.at(-1)! };
  };
  const log = () => el('assistant-log').children.map((line: any) => line.textContent);
  const idle = () => assert.deepEqual(
    [el('assistant-stop').hidden, el('assistant-send').hidden, el('assistant-send').disabled, el('assistant-live').hidden, el('assistant-live').textContent, el('assistant-status').textContent],
    [true, false, false, true, '', '']);
  return { ...page, start, log, idle };
}

test('通用助手页用同一接口展示流式文字和最终结果，请求不带会话', async () => {
  assert.match(read('assistant.html'), /id="assistant-live" aria-hidden="true" hidden/);
  const page = await assistant();
  const { done, call } = await page.start('查笔记');
  assert.equal(call.path, '/api/agent?module=knowledge');
  assert.deepEqual(Object.keys(call.headers).sort(), ['Accept', 'Content-Type']);
  assert.equal(page.el('assistant-stop').hidden, false);
  call.emit('progress', { stage: 'accepted' });
  call.emit('delta', { text: '<b>回复</b>' });
  await tick();
  assert.equal(page.el('assistant-live').textContent, '<b>回复</b>');
  call.emit('result', { action: 'text', text: '笔记内容' });
  await done;
  assert.deepEqual(page.log(), ['查笔记', '笔记内容']);
  page.idle();
});

test('通用助手页可以停止，断线、服务端错误和旧浏览器都有明确结果', async () => {
  const page = await assistant();
  const { done, call } = await page.start('查笔记');
  call.emit('progress', { stage: 'accepted' });
  await tick();
  page.el('assistant-stop').onclick();
  await done;
  assert.equal(call.signal!.aborted, true);
  assert.deepEqual(page.log(), ['查笔记', '已停止。']);
  page.idle();

  const cut = await page.start('查笔记');
  cut.call.fail();
  await cut.done;
  assert.match(page.log().at(-1)!, /连接中断/);
  const bad = await page.start('查笔记');
  bad.call.emit('error', { error: '笔记不可用', status: 400 });
  await bad.done;
  assert.equal(page.log().at(-1), '笔记不可用');
  page.idle();

  const old = await assistant({ legacy: true });
  old.replies.push(Response.json({ action: 'text', text: '笔记内容' }));
  const plain = await old.start('查笔记');
  await plain.done;
  assert.deepEqual(plain.call.headers, { 'Content-Type': 'application/json' });
  assert.equal(old.log().at(-1), '笔记内容');
  old.idle();
});

test('向上翻看历史时不强行拉回底部，点回到底部或发新消息再归位', async () => {
  const page = await booking();
  const scroll = page.el('agent-scroll');
  const toBottom = page.el('agent-to-bottom');
  scroll.clientHeight = 400;
  scroll.scrollHeight = 1000;
  scroll.scrollTop = 600;
  scroll.dispatch('scroll');
  assert.equal(toBottom.hidden, true);

  // 模拟用户向上翻看历史，流式输出和最终回复都不强行把滚动条拉回底部。
  const { done, call } = await page.start('捡漏是什么');
  assert.equal(scroll.scrollTop, 1000);
  scroll.scrollTop = 120;
  scroll.dispatch('scroll');
  assert.equal(toBottom.hidden, false);

  call.emit('progress', { stage: 'model' });
  call.emit('delta', { text: '捡漏会反复查询。' });
  await tick();
  assert.equal(scroll.scrollTop, 120);
  assert.equal(toBottom.hidden, false);

  call.emit('result', chatReply);
  await done;
  assert.equal(scroll.scrollTop, 120);
  assert.equal(toBottom.hidden, false);

  // 点击“回到底部”后立即归位并隐藏按钮。
  toBottom.onclick();
  assert.equal(scroll.scrollTop, 1000);
  assert.equal(toBottom.hidden, true);
});
