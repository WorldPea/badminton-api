import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const read = (file: string) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
const item = {
  id: 'row-a', date: '2027-01-02', recordedAt: '2026-12-31 07:01', verifiedAt: '2026-12-31 07:31',
  mode: '定时', target: '14:00–16:00，B7、B6、B4，2 块', actual: { window: ['14:00','16:00'], courts: ['B4','B6'] },
  status: '已支付', reason: '按原条件订到', evidence: '核对原单', pending: false, reusable: true,
};
const view = { version: 'v1', enabled: true, items: [item] };
const blank = { version: 'v2', enabled: false, items: [] };

function panel() {
  const boxes = new Map<string, any>();
  const element = (attrs = '') => {
    let text = '';
    return {
      children: [] as any[], open: false, value: '', hidden: attrs.includes('hidden'), disabled: attrs.includes('disabled'),
      set innerHTML(_: string) { assert.fail('经历内容只能以纯文本显示'); },
      get textContent(): string { return text + this.children.map(c => c.textContent).join(' '); },
      set textContent(value: string) { text = value; this.children = []; },
      showModal() { this.open = true; }, close() { this.open = false; }, focus() {}, setAttribute() {},
      appendChild(child: any) { this.children.push(child); return child; },
    };
  };
  for (const [, id, attrs] of read('index.html').matchAll(/\bid="([^"]+)"([^>]*)>/g)) boxes.set(id, element(attrs));
  const el = (id: string) => boxes.get(id) ?? assert.fail('缺少 ' + id);
  const requests: any[] = [], replies: any[] = [], prompts: string[] = [];
  let approved = false;
  const ctx = vm.createContext({
    $: el, document: { createElement: () => element() }, state: { header: { stadium: { name: '合成馆' }, today: '2027-01-04' } },
    confirm(msg: string) { prompts.push(msg); return approved; },
    bookingAgent: { async episodes(fields: unknown) {
      requests.push(structuredClone(fields));
      const reply = replies.shift() ?? assert.fail('不应请求服务端');
      if (reply instanceof Error) throw reply;
      return reply;
    } },
  });
  vm.runInContext(read('episodes.js'), ctx);
  const { open, reset } = ctx.episodePanel;
  const rows = () => el('episode-list').children;
  const find = (row: any, label: string): any => row.textContent === label
    ? row : row.children.map((child: any) => find(child, label)).find(Boolean);
  return { el, open, reset, requests, replies, prompts, rows, find, allow: () => { approved = true; } };
}

test('只按需读取本馆经历，明确确认才开启或关闭，关闭后保留原记录', async () => {
  assert.match(read('index.html'), /id="agent-episodes"[^>]*>订场经历/);
  assert.match(read('index.html'), /src="\/episodes.js"[\s\S]*src="\/agent.js"/);
  assert.doesNotMatch(read('episodes.js'), /(?:local|session)Storage|innerHTML|console\.|\/api\//);
  const { el, open, requests, replies, allow } = panel();
  assert.deepEqual(requests, []);
  replies.push(blank);
  await open();
  assert.equal(el('episode-panel').open, true);
  assert.match(el('episode-scope').textContent, /合成馆/);
  assert.equal(el('episode-clear').disabled, true);
  await el('episode-toggle').onclick();
  assert.deepEqual(requests, [{ action: 'view' }]);
  allow();
  replies.push(view, { ...view, version: 'v3', enabled: false });
  await el('episode-toggle').onclick();
  await el('episode-toggle').onclick();
  assert.deepEqual(requests.slice(1), [
    { action: 'enable', version: 'v2', confirmed: true },
    { action: 'disable', version: 'v1', confirmed: true },
  ]);
  assert.match(el('episode-list').textContent, /B4/);
  assert.match(el('episode-toggle').textContent, /开启/);
});

test('目标、实际场次和核实依据分开展示，待核对或不支持的记录不能参考', async () => {
  const { el, open, requests, rows, find } = panel();
  const pending = { ...item, id: 'pending', pending: true, status: '支付待核对', reason: '<img src=x>' };
  const missed = { ...item, id: 'missed', actual: undefined, reusable: false, status: '未凑齐' };
  await open({ ...view, items: [item, pending, missed], message: '合成的历史说明' });
  assert.deepEqual(requests, []);
  assert.match(el('episode-status').textContent, /历史说明/);
  assert.match(el('episode-warning').textContent, /原订单.*扣款/);
  const shown = rows().find((r: any) => r.textContent.includes(item.status));
  for (const value of [item.target, item.recordedAt, item.verifiedAt, item.evidence, item.reason, 'B4 › B6']) {
    assert.ok(shown.textContent.includes(value), value);
  }
  assert.ok(el('episode-list').textContent.includes('<img src=x>'));
  assert.equal(rows().filter((r: any) => find(r, '参考实订场次')).length, 1);
  assert.ok(find(shown, '参考实订场次'));
});

test('仅参考实订场次，核对本次日期后方可重新试算，阻止旧按钮、历史日期默认带入和重复点击', async () => {
  const { el, open, requests, rows, find, replies } = panel();
  await open(view);
  const select = find(rows()[0], '参考实订场次');
  await select.onclick();
  const date = el('episode-date');
  assert.equal(date.value, '');
  assert.match(el('episode-actual').textContent, /14:00–16:00.*B4 › B6.*2 块/);
  assert.doesNotMatch(el('episode-actual').textContent, /B7|支付|定时|2027-01-02/);
  const first = el('episode-apply').onclick;
  for (const input of ['', '2027-01-01', '2027-02-30', '2027-01-12T14:00']) {
    date.value = input;
    await first();
  }
  assert.deepEqual(requests, []);
  el('episode-back').onclick();
  date.value = '2027-01-09';
  await first();
  assert.deepEqual(requests, []);
  await select.onclick();
  date.value = '2027-01-09';
  date.oninput();
  const pending = Promise.withResolvers<object>();
  replies.push(pending.promise);
  const apply = el('episode-apply').onclick;
  const done = apply();
  await apply();
  assert.deepEqual(requests, [{ action: 'reuse', id: item.id, date: '2027-01-09', version: view.version, confirmed: true }]);
  pending.resolve({});
  await done;
  assert.equal(el('episode-panel').open, false);
  assert.equal(el('episode-list').textContent, '');
  assert.equal(date.value, '');
  await apply();
  assert.equal(requests.length, 1);
});

test('指定记录的拟用日期不流入其他场次，删除和清空须逐次确认且不能复用旧按钮', async () => {
  const { el, open, requests, rows, find, replies, prompts, allow } = panel();
  const picked = { ...item, id: 'row-b', date: '2027-01-03' };
  await open({ ...view, items: [item, picked], selected: picked.id, proposedDate: '2027-01-10' });
  const chosen = rows().find((r: any) => r.textContent.includes(picked.date));
  const other = rows().find((r: any) => r.textContent.includes(item.date));
  find(chosen, '参考实订场次').onclick();
  assert.equal(el('episode-date').value, '2027-01-10');
  el('episode-back').onclick();
  find(other, '参考实订场次').onclick();
  assert.equal(el('episode-date').value, '');
  el('episode-back').onclick();
  const forget = find(chosen, '忘掉这条').onclick;
  await forget();
  await el('episode-clear').onclick();
  assert.deepEqual(requests, []);
  assert.ok(prompts[0].includes(picked.date));
  assert.match(prompts[1], /任务.*订单/);
  allow();
  replies.push({ ...view, version: 'v5' }, blank);
  await forget();
  await forget();
  await el('episode-clear').onclick();
  assert.deepEqual(requests, [
    { action: 'forget', id: picked.id, version: 'v1', confirmed: true },
    { action: 'clear', version: 'v5', confirmed: true },
  ]);
});

test('换号、关闭或操作失败清空旧内容，迟到回复不覆盖新账号，不自动重发', async () => {
  const { open, el, replies, requests, reset, allow } = panel();
  const pending = Promise.withResolvers<object>();
  replies.push(pending.promise);
  const loading = open();
  el('episode-close').onclick();
  await open(blank);
  pending.resolve(view);
  await loading;
  assert.equal(el('episode-list').textContent, '');
  assert.equal(el('episode-history').inert, false);
  reset();
  await open(view);
  allow();
  const clear = el('episode-clear').onclick;
  replies.push(new Error('network'));
  await clear();
  assert.match(el('episode-error').textContent, /重新读取/);
  assert.equal(el('episode-list').textContent, '');
  await clear();
  assert.equal(requests.length, 2);
  replies.push(view);
  await el('episode-reload').onclick();
  const next = Promise.withResolvers<object>();
  replies.push(next.promise);
  const saving = el('episode-clear').onclick();
  reset();
  await open(blank);
  next.resolve(view);
  await saving;
  assert.equal(el('episode-list').textContent, '');
  assert.equal(el('episode-error').textContent, '');
  assert.equal(el('episode-toggle').disabled, false);
  assert.equal(el('episode-panel').open, true);
});

test('同条经历返回后再选时旧确认作废，试算失败后不复用选择，也不自动再查', async () => {
  const { el, open, rows, replies, find, requests } = panel();
  await open(view);
  const choose = find(rows()[0], '参考实订场次').onclick;
  choose();
  const old = el('episode-apply').onclick;
  el('episode-back').onclick();
  choose();
  el('episode-date').value = '2027-01-09';
  el('episode-date').oninput();
  await old();
  assert.equal(requests.length, 0);
  replies.push(Object.assign(new Error('订场范围已变化，请刷新。'), { status: 400 }));
  await el('episode-apply').onclick();
  assert.match(el('episode-error').textContent, /范围已变化/);
  assert.equal(el('episode-apply').onclick, null);
  assert.equal(el('episode-date').value, '');
  assert.equal(el('episode-actual').textContent, '');
  assert.equal(el('episode-reload').hidden, false);
  assert.equal(requests.length, 1);
});
