import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const read = (file: string) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
const initial = { courts: ['B7', 'B4'], courtsNeeded: 2, weekdayWindow: ['20:00', '22:00'], weekendWindow: ['14:00', '16:00'] };
const view = { preferences: initial, version: 'v1', canImport: false };
const next = { courts: ['A7', 'B4'], courtsNeeded: 1, weekendWindow: ['16:00', '18:00'] };
const preview = { ...view, proposal: { id: 'p1', next } };

function panel() {
  const elements = new Map<string, any>();
  const element = (attrs = '') => ({
    open: false, checked: false, value: '', textContent: '', hidden: attrs.includes('hidden'), disabled: attrs.includes('disabled'),
    focus() {}, appendChild() {}, setAttribute() {}, classList: { toggle() {} },
    set innerHTML(_: string) { assert.fail('必须以纯文本展示习惯'); },
    showModal() { assert.equal(this.open, false); this.open = true; },
    close() { this.open = false; },
  });
  for (const [, id, attrs] of read('index.html').matchAll(/\bid="([^"]+)"([^>]*)>/g)) elements.set(id, element(attrs));
  const el = (id: string) => elements.get(id) ?? assert.fail('缺少控件 ' + id);
  const requests: any[] = [];
  const replies: any[] = [];
  const context = vm.createContext({
    $: el, document: { createElement: () => element() }, state: { header: { stadium: { name: '合成馆' } } },
    bookingAgent: { async preferences(fields: unknown) {
      requests.push(structuredClone(fields));
      const data = replies.shift() ?? assert.fail('未预期的管理请求');
      if (data instanceof Error) throw data;
      return data;
    } },
  });
  vm.runInContext(read('preferences.js'), context);
  const { open, reset } = context.preferencePanel;
  return { open, reset, el, requests, replies };
}

test('习惯面板独立于订场卡。点击预览时按原顺序传四项内的条件，确认只传当前提议标识', async () => {
  const html = read('index.html');
  assert.match(html, /id="agent-manage-pref"[^>]*>管理习惯/);
  assert.match(html, /src="\/app.js"[\s\S]*src="\/preferences.js"[\s\S]*src="\/agent.js"/);
  assert.doesNotMatch(read('preferences.js'), /(?:local|session)Storage|innerHTML|console\./);
  const { open, el, requests, replies } = panel();
  replies.push(view);
  await open();
  assert.equal(el('pref-panel').open, true);
  assert.match(el('pref-scope').textContent, /合成馆/);
  assert.deepEqual(requests, [{ action: 'view' }]);
  assert.equal(el('pref-preview').disabled, true);
  assert.equal(el('pref-import-area').hidden, true);
  assert.equal(el('pref-weekday-start').value, '20:00');
  el('pref-courts').value = 'a7，b4';
  el('pref-count').value = '1';
  el('pref-weekday-clear').onclick();
  el('pref-weekend-start').value = '16:00';
  el('pref-weekend-end').value = '18:00';
  el('pref-edit').oninput();
  assert.equal(el('pref-preview').disabled, false);
  replies.push(preview);
  await el('pref-preview').onclick();
  assert.deepEqual(requests[1], { action: 'preview', preferences: next, version: 'v1' });
  assert.equal(el('pref-edit').hidden, true);
  assert.equal(el('pref-review').hidden, false);
  assert.match(el('pref-old-courts').textContent, /B7.*B4/);
  assert.match(el('pref-new-courts').textContent, /A7.*B4/);
  assert.match(el('pref-new-weekday').textContent, /删除|清除/);
  const saved = Promise.withResolvers<typeof view>();
  replies.push(saved.promise);
  const submit = el('pref-save').onclick;
  const done = submit();
  await submit();
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2], { action: 'save', proposalId: 'p1', confirmed: true });
  saved.resolve({ preferences: { ...initial, ...next }, version: 'v2', canImport: false });
  await done;
  await submit();
  assert.equal(requests.length, 3);
  assert.equal(el('pref-review').hidden, true);
  assert.match(el('pref-status').textContent, /已保存/);
});

test('管理习惯可单独填写一项，场号重复、超出范围、块数冲突或时段不完整时不发请求', async () => {
  const { open, el, requests, replies } = panel();
  await open({ ...view, preferences: {} });
  for (const invalid of ['B4 B4', 'B8', 'A4、A0', 'A7 充值', 'A3、B3、V4']) {
    el('pref-courts').value = invalid;
    el('pref-edit').oninput();
    assert.equal(el('pref-preview').disabled, true, invalid);
    await el('pref-preview').onclick();
  }
  el('pref-courts').value = 'A3';
  el('pref-count').value = '2';
  el('pref-edit').oninput();
  assert.equal(el('pref-preview').disabled, true);
  el('pref-count').value = '';
  el('pref-weekend-start').value = '17:00';
  for (const end of ['', '16:00', '17:00', '17:30', '24:00']) {
    el('pref-weekend-end').value = end;
    el('pref-edit').oninput();
    assert.equal(el('pref-preview').disabled, true, end);
  }
  assert.deepEqual(requests, []);
  el('pref-courts').value = '';
  el('pref-weekend-end').value = '19:00';
  el('pref-edit').oninput();
  assert.equal(el('pref-preview').disabled, false);
  replies.push({ ...view, preferences: {}, proposal: { id: 'p2', next: { weekendWindow: ['17:00', '19:00'] } } });
  await el('pref-preview').onclick();
  assert.deepEqual(requests[0], { action: 'preview', preferences: { weekendWindow: ['17:00', '19:00'] }, version: 'v1' });
});

test('清空全部先预览，取消后保留原值。旧确认不能确认下一次对话提议', async () => {
  const { open, el, requests, replies } = panel();
  await open(view);
  replies.push({ ...view, proposal: { id: 'remove', next: {} } }, view);
  await el('pref-clear').onclick();
  assert.deepEqual(requests[0], { action: 'preview', preferences: {}, version: 'v1' });
  assert.match(el('pref-save').textContent, /清空/);
  const old = el('pref-save').onclick;
  await el('pref-cancel').onclick();
  assert.deepEqual(requests[1], { action: 'cancel', proposalId: 'remove' });
  assert.match(el('pref-courts').value, /B7.*B4/);
  el('pref-close').onclick();
  assert.equal(el('pref-panel').open, false);
  await open(preview);
  assert.equal(el('pref-review').hidden, false);
  await old();
  assert.equal(requests.length, 2);
  replies.push(view);
  await el('pref-panel').oncancel({ preventDefault() {} });
  assert.deepEqual(requests[2], { action: 'cancel', proposalId: 'p1' });
  assert.equal(el('pref-panel').open, false);
  assert.equal(el('pref-old-courts').textContent, '');
});

test('旧配置只有明确认领后可预览，保存断线后不允许重发，重新读取再核对', async () => {
  const { open, el, requests, replies } = panel();
  const blank = { ...view, canImport: true, preferences: {} };
  await open(blank);
  assert.equal(el('pref-import-area').hidden, false);
  assert.equal(el('pref-import').disabled, true);
  await el('pref-import').onclick();
  assert.equal(requests.length, 0);
  el('pref-owner').checked = true;
  el('pref-owner').onchange();
  assert.equal(el('pref-import').disabled, false);
  replies.push({ ...blank, proposal: { ...preview.proposal, importing: true } }, new Error('network'));
  await el('pref-import').onclick();
  assert.deepEqual(requests[0], { action: 'import', version: 'v1', belongsHere: true });
  assert.match(el('pref-save').textContent, /导入/);
  const save = el('pref-save').onclick;
  await save();
  assert.match(el('pref-error').textContent, /重新读取/);
  await save();
  assert.equal(requests.length, 2);
  assert.equal(el('pref-reload').hidden, false);
  replies.push(view);
  await el('pref-reload').onclick();
  assert.deepEqual(requests[2], { action: 'view' });
  assert.equal(el('pref-owner').checked, false);
  assert.equal(el('pref-import-area').hidden, true);
});

test('切换账号立即清空面板，旧加载、预览或保存迟到都不改新面板', async () => {
  for (const stage of ['view', 'preview', 'save']) {
    const { open, reset, el, requests, replies } = panel();
    const pending = Promise.withResolvers<any>();
    replies.push(pending.promise);
    if (stage !== 'view') await open(stage === 'save' ? preview : view);
    const done = stage === 'view' ? open() : el(stage === 'save' ? 'pref-save' : 'pref-clear').onclick();
    reset();
    assert.equal(el('pref-courts').value, '');
    assert.equal(el('pref-old-courts').textContent, '');
    assert.equal(el('pref-panel').open, false);
    await open({ ...view, preferences: { courts: ['B2'] } });
    pending.resolve(preview);
    await done;
    assert.equal(requests.length, 1);
    assert.equal(el('pref-review').hidden, true);
    assert.equal(el('pref-courts').value, 'B2');
  }
});
