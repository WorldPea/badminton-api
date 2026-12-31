import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const read = (file: string) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
const badminton = { id: 'badminton', name: '订场助手', page: '/' };
const knowledge = { id: 'knowledge', name: '笔记助手' };

async function page(modules: { id: string; name: string; page?: string }[] | null, search = '', home = false) {
  const html = read(home ? 'index.html' : 'assistant.html');
  const elements = new Map();
  const el = (id: string) => elements.get(id);
  const createElement = () => ({
    value: '', textContent: '', children: [] as any[],
    appendChild(child: any) { this.children.push(child); },
    replaceChildren() { this.children = []; },
    focus() {}, scrollIntoView() {},
    set innerHTML(_: string) { throw new Error('只能展示纯文本'); },
  });
  for (const [, id, attrs] of html.matchAll(/\bid="([^"]+)"([^>]*)>/g)) {
    elements.set(id, { ...createElement(), hidden: /\bhidden\b/.test(attrs), disabled: /\bdisabled\b/.test(attrs) });
  }
  const requests: { path: string; method?: string; body?: unknown }[] = [];
  const replies: any[] = [];
  const ctx = vm.createContext({
    document: { getElementById: el, createElement }, location: { search }, URLSearchParams,
    async fetch(path: string, options?: { method: string; body: string }) {
      requests.push({ path, method: options?.method, body: options && JSON.parse(options.body) });
      if (path === '/api/modules') return { ok: modules !== null, json: async () => ({ modules }) };
      const reply = replies.shift();
      return { ok: !reply?.error, json: async () => reply };
    },
  });
  await vm.runInContext(read(home ? 'module-nav.js' : 'assistant.js'), ctx);
  const submit = (text: string) => {
    el('assistant-input').value = text;
    return el('assistant-form').onsubmit?.({ preventDefault() {} });
  };
  return { el, requests, replies, submit };
}

test('订场首页只在有通用助手时添加入口，旧服务和仅启用订场时不显示', async () => {
  assert.match(read('index.html'), /src="\/module-nav\.js"/);
  for (const modules of [null, [badminton]]) {
    const { el, requests } = await page(modules, '', true);
    assert.equal(el('module-nav').hidden, true);
    assert.deepEqual(requests.map(r => r.path), ['/api/modules']);
  }
  const { el } = await page([knowledge, badminton], '', true);
  assert.equal(el('module-nav').hidden, false);
  const [link] = el('module-nav').children;
  assert.equal(link.textContent, knowledge.name);
  assert.equal(link.href, '/assistant.html?module=knowledge');
  assert.equal(link.target, '_blank');
  assert.equal(link.rel, 'noopener');
});

test('独立笔记页只请求模块和单条问题，纯文本展示结果，连续发送不回传查询内容', async () => {
  const html = read('assistant.html');
  assert.match(html, /notes\.local\//);
  assert.doesNotMatch(html + read('assistant.js'), /\/(app|tasks|agent)\.js|模型设置|apiKey|agent\/config|innerHTML/i);
  const { el, requests, replies, submit } = await page([knowledge]);
  assert.equal(el('assistant-title').textContent, knowledge.name);
  assert.equal(el('module-nav').hidden, true);
  assert.equal(el('assistant-input').disabled, false);
  const query = '<b>查笔记</b>';
  const excerpt = '<img src=x onerror=alert(1)>\n笔记原文';
  replies.push({ action: 'text', text: excerpt }, { action: 'text', text: '已找到' });
  await submit('   ');
  await Promise.all([submit(query), submit('误触')]);
  assert.deepEqual(el('assistant-log').children.map((line: any) => line.textContent), [query, excerpt]);
  await submit('第二次');
  assert.deepEqual(requests.map(r => r.path), ['/api/modules', '/api/agent?module=knowledge', '/api/agent?module=knowledge']);
  assert.deepEqual(requests.slice(1).map(r => r.body), [query, '第二次'].map(content => ({ messages: [{ role: 'user', content }] })));
  assert.ok(requests.slice(1).every(r => r.method === 'POST'));
});

test('仅 MCP 页提示外部查询，工具结果按文本显示且不带入下一次提问', async () => {
  const modules = [badminton, knowledge, { id: 'mcp', name: 'MCP 助手' }];
  const { el, requests, replies, submit } = await page(modules, '?module=mcp');
  assert.equal(el('mcp-guide').hidden, false);
  assert.equal(el('knowledge-guide').hidden, true);
  assert.equal((await page(modules, '?module=knowledge')).el('mcp-guide').hidden, true);
  assert.match(read('assistant.html'), /查询条件会发给外部只读工具/);
  const result = '<script>外部结果</script>';
  replies.push({ action: 'text', text: result }, { action: 'text', text: '阴' });
  await submit('查询天气');
  assert.equal(el('assistant-log').children.at(-1).textContent, result);
  await submit('另一座城市');
  assert.deepEqual(requests.at(-1), {
    path: '/api/agent?module=mcp', method: 'POST', body: { messages: [{ role: 'user', content: '另一座城市' }] },
  });
});

test('双开时通用页默认跳过专用模块，保留回首页的入口，切换助手不携带历史', async () => {
  const other = { id: 'other', name: '其他助手' };
  const modules = [badminton, knowledge, other];
  const first = await page(modules);
  assert.equal(first.el('assistant-title').textContent, knowledge.name);
  assert.equal(first.el('module-nav').hidden, false);
  const [home, next] = first.el('module-nav').children;
  assert.equal(home.href, '/');
  assert.equal(next.href, '/assistant.html?module=other');
  first.replies.push({ action: 'text', text: '笔记内容' });
  await first.submit('查笔记');
  const second = await page(modules, '?module=other');
  assert.equal(second.el('assistant-title').textContent, other.name);
  assert.equal(second.el('assistant-log').children.length, 0);
  second.replies.push({ action: 'text', text: '好' });
  await second.submit('你好');
  assert.equal(second.requests.at(-1)?.path, '/api/agent?module=other');
  assert.deepEqual(second.requests.at(-1)?.body, { messages: [{ role: 'user', content: '你好' }] });
});

test('清单不可用、没有通用模块或指向未启用及专用模块时，禁止发送', async () => {
  for (const [modules, search] of [
    [null, ''], [[badminton], ''], [[knowledge], '?module=missing'],
    [[badminton, knowledge], '?module=badminton'], [[knowledge], '?module=knowledge&module=other'],
  ] as const) {
    const { el, requests, submit } = await page(modules && [...modules], search);
    assert.equal(el('assistant-input').disabled, true);
    await submit('不应提交');
    assert.deepEqual(requests.map(r => r.path), ['/api/modules']);
  }
});

test('中文选字和换行不提交，回车发送，错误和异常动作只展示提示，清空后恢复入口', async () => {
  const { el, requests, replies, submit } = await page([badminton, knowledge], '?module=knowledge');
  const input = el('assistant-input');
  const form = el('assistant-form');
  const log = el('assistant-log');
  assert.equal(el('knowledge-guide').hidden, false);
  assert.equal(form.hidden, false);
  let sent;
  form.requestSubmit = () => { sent = submit('测试'); };
  const enter = { key: 'Enter', preventDefault() {} };
  input.onkeydown({ ...enter, isComposing: true });
  input.onkeydown({ ...enter, shiftKey: true });
  assert.equal(requests.length, 1);
  replies.push({ error: '请简化问题' }, { action: 'book', text: '意外动作' });
  input.onkeydown(enter);
  await sent;
  assert.equal(log.children.at(-1).textContent, '请简化问题');
  await submit('另一问题');
  assert.match(log.children.at(-1).textContent, /未收到有效回复/);
  assert.deepEqual(requests.map(r => r.path), ['/api/modules', '/api/agent?module=knowledge', '/api/agent?module=knowledge']);
  el('assistant-clear').onclick();
  assert.equal(log.children.length, 0);
  assert.equal(el('assistant-start').hidden, false);
  assert.equal(el('assistant-clear').hidden, true);
});
