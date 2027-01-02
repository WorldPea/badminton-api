import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { WebSession } from './modules.ts';

const session = 'test-profile-session-0001';
const owner: WebSession = { id: 'private-web-a', active: () => true };
const other: WebSession = { id: 'private-web-b', active: () => true };
const habits = { courts: ['B7','B6','B4'], courtsNeeded: 2, weekdayWindow: ['20:00','22:00'], weekendWindow: ['14:00','16:00'] };
const proposed = { ...habits, weekendWindow: ['16:00','18:00'] };

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preference-management-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(import.meta.dirname, path.join(root, 'src'), { recursive: true, filter: f => !f.endsWith('.test.ts') });
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  const load = (file: string) => import(pathToFileURL(path.join(root, 'src', file)).href);
  const config: typeof import('./config.ts') = await load('config.ts');
  const { runForModel }: typeof import('./core/permission.ts') = await load('core/permission.ts');
  const { createBadmintonModule }: typeof import('./modules/badminton/index.ts') = await load('modules/badminton/index.ts');
  const file = path.join(config.DATA_DIR, 'preferences.local.json');
  const old = path.join(root, 'preferences.local.json');
  const account = (key?: string, token = 'private-token') =>
    config.saveCredentials({ xCentreToken: token, c: 'private-c', accountKey: key, altySsoToken: 'private-sso' });
  account('private-account-a');
  const url = new URL('http://localhost/');
  const requests: any[] = [];
  const answers: object[] = [];
  let venueCalls = 0;
  const { MtopClient } = await load('mtop.ts');
  t.mock.method(MtopClient.prototype, 'call', async (name: string) => {
    venueCalls++;
    if (name.endsWith('stadium.detail')) return { data: { name: '合成场馆' } };
    if (name.endsWith('queryDailySummary')) return { data: { result: [] } };
    throw new Error('不允许查询库存或交易');
  });
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(url.hostname, 'offline.invalid');
    requests.push(JSON.parse(String(init.body)));
    const args = answers.shift() ?? assert.fail('不应请求模型');
    const tool = { id: 'one', type: 'function', function: { name: 'planBooking', arguments: JSON.stringify(args) } };
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [tool] } }] });
  });
  let mod = createBadmintonModule();
  const header = (web = owner) => mod.routes!['GET /api/state']({}, url, web) as Promise<any>;
  let scope: string = (await header()).agentScope;
  const refresh = async (web = owner) => { scope = (await header(web)).agentScope; };
  const request = (fields: object, web = owner) =>
    mod.routes!['POST /api/agent/preferences']({ session, scope, ...fields }, url, web) as Promise<any>;
  const view = () => request({ action: 'view' });
  const preview = async (preferences: object) => request({ action: 'preview', version: (await view()).version, preferences });
  const save = (proposalId: string, fields: object = {}, web = owner) =>
    request({ action: 'save', proposalId, confirmed: true, ...fields }, web);
  const say = (content: string, id: string | undefined = session, web = owner) =>
    mod.reply([{ role: 'user', content }], id, { signal: new AbortController().signal, webSession: web, agentScope: scope }) as Promise<any>;
  const startModel = () => fs.writeFileSync(path.join(root, 'agent.local.json'),
    '{"baseUrl":"https://offline.invalid","model":"mock","apiKey":"private-test"}');
  const restart = async () => { mod = createBadmintonModule(); await refresh(); };
  const set = async (prefs: object = habits) => save((await preview(prefs)).proposal.id);
  return { file, old, load, config, account, mod, view, preview, save, say, header, refresh, request,
    requests, answers, startModel, restart, set, runForModel, calls: () => venueCalls };
}

test('只有核对过差异并明确确认才保存，重复点击或本地模型工具不能写入', async t => {
  const f = await fixture(t);
  const before = f.calls();
  const initial = await f.view();
  assert.deepEqual(initial.preferences, {});
  const draft = await f.preview(habits);
  assert.deepEqual(draft.preferences, {});
  assert.deepEqual(draft.proposal.next, habits);
  assert.equal(fs.existsSync(f.file), false);
  assert.doesNotMatch(JSON.stringify(draft), /private-|accountKey|mobile|confirm|fast|cardPay|maxPrice/);
  const id = draft.proposal.id;
  for (const fields of [{ confirmed: false }, { confirmed: 'true' }, { confirmed: 1 }, { preferences: proposed },
    { confirm: true }, { cardPay: true }, { scope: 'wrong' }, { session: 'different-session-01' }])
    await assert.rejects(f.save((await f.preview(habits)).proposal.id, fields));
  const shared = (await f.preview(habits)).proposal.id;
  await assert.rejects(f.save(shared, {}, other));
  const otherScope = (await f.header(other)).agentScope;
  await assert.rejects(f.save(shared, { scope: otherScope }, other));
  assert.equal(fs.existsSync(f.file), false);
  const model = await f.preview(habits);
  await assert.rejects(f.runForModel(() => f.save(model.proposal.id)), /模型不能/);
  assert.equal(fs.existsSync(f.file), false);
  const saved = await f.set();
  assert.deepEqual(saved.preferences, habits);
  assert.equal(saved.proposal, undefined);
  assert.notEqual(saved.version, initial.version);
  await assert.rejects(f.save(id));
  assert.equal(f.calls(), before + 2, '仅模拟第二台网页登录时获取页面状态');
  assert.deepEqual((await f.request({ action: 'view', scope: otherScope }, other)).preferences, habits);
  assert.deepEqual(f.requests, []);
  const raw = fs.readFileSync(f.file, 'utf8');
  assert.doesNotMatch(raw, /private-|accountKey|mobile|proposal|token|cardPay|fast|maxPrice|session/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(Object.values(JSON.parse(raw).profiles)[0] as object).sort(), Object.keys(habits).sort());
  const state = await f.header();
  assert.equal(state.hasPreferences, true);
  assert.doesNotMatch(JSON.stringify(state), /private-|preferences\.local/);
  await f.restart();
  assert.deepEqual((await f.view()).preferences, habits);
  assert.deepEqual((await f.preview(habits)).proposal, undefined);
  for (const name of ['tasks.json','orders.jsonl']) assert.equal(fs.existsSync(path.join(f.config.DATA_DIR, name)), false);
});

test('严格四字段、格式与块数校验，旧文件先确认归属再导入，原件不被覆盖，清空后不复活', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.old, JSON.stringify(habits));
  const original = fs.readFileSync(f.old, 'utf8');
  const empty = await f.view();
  assert.equal(empty.canImport, true);
  assert.deepEqual(empty.preferences, {});
  assert.equal((await f.header()).hasPreferences, false);
  const legacy = { action: 'import', version: empty.version };
  await assert.rejects(f.request(legacy));
  const proposed = await f.request({ ...legacy, belongsHere: true });
  assert.deepEqual(proposed.proposal.next, habits);
  assert.ok(proposed.proposal.importing);
  assert.equal(fs.existsSync(f.file), false);
  fs.writeFileSync(f.old, JSON.stringify({ ...habits, courtsNeeded: 1 }));
  await assert.rejects(f.save(proposed.proposal.id), /变|重新/);
  assert.equal(fs.existsSync(f.file), false);
  fs.writeFileSync(f.old, original);
  const fresh = await f.request({ ...legacy, belongsHere: true });
  const imported = await f.save(fresh.proposal.id);
  assert.deepEqual(imported.preferences, habits);
  assert.equal(imported.canImport, false);
  assert.equal(fs.readFileSync(f.old, 'utf8'), original);
  for (const bad of [
    { courtsNeeded: 0 }, { courtsNeeded: 5 }, { courtsNeeded: 1.1 }, { courtsNeeded: '2' }, { courts: ['B7','B7'] },
    { courts: ['B8'] }, { courts: ['B6'], courtsNeeded: 2 }, { courts: [] }, { weekendWindow: ['14:30','16:00'] },
    { weekdayWindow: ['07:00','09:00'] }, { weekdayWindow: ['20:00','19:00'] }, { courts: ['private-data'] },
    ...['maxPrice','cardMaxYuan','maxCardPayment','allowFullPrice','cardPay','confirm','fast','allowSingleFallback',
      'accountKey','mobile','excludeCourts','orderId','date','instructions','__proto__','toString'].map(key => ({ [key]: 'private-data' })),
  ]) await assert.rejects(f.preview(bad), (error: Error) => !error.message.includes('private-data'));
  assert.deepEqual((await f.view()).preferences, habits);
  await f.set({});
  assert.deepEqual((await f.view()).preferences, {});
  await f.restart();
  assert.equal((await f.view()).canImport, false);
  assert.deepEqual((await f.view()).preferences, {});
  await assert.rejects(f.request({ ...legacy, version: (await f.view()).version, belongsHere: true }));
  assert.equal(fs.readFileSync(f.old, 'utf8'), original);
});

test('同账号续期和重启可继续，不同账号、场馆、项目隔离，身份不明拒绝管理', async t => {
  const f = await fixture(t);
  const cfg = f.config.loadConfig();
  await f.set();
  const proposal = (await f.preview(proposed)).proposal;
  f.account('private-account-a', 'private-renewed');
  assert.deepEqual((await f.view()).preferences, habits);
  f.account('private-account-b');
  await assert.rejects(f.view(), /失效|刷新/);
  await f.refresh();
  assert.deepEqual((await f.view()).preferences, {});
  await assert.rejects(f.save(proposal.id));
  await f.set(proposed);
  for (const key of ['stadiumId','propertyValueId'] as const) {
    f.config.saveConfig({ ...cfg, [key]: cfg[key] + 1 });
    await f.refresh();
    assert.deepEqual((await f.view()).preferences, {});
    await f.set({ ...habits, courtsNeeded: 1 });
  }
  f.config.saveConfig(cfg);
  await f.refresh();
  assert.deepEqual((await f.view()).preferences, proposed);
  f.account(undefined);
  await f.refresh();
  await assert.rejects(f.view(), /账号/);
  await assert.rejects(f.preview(habits), /账号/);
  assert.equal((await f.header()).hasPreferences, false);
  f.account('private-account-a');
  await f.refresh();
  assert.deepEqual((await f.view()).preferences, habits);
  await assert.rejects(f.request({ action: 'view' }, { ...owner, active: () => false }), /失效|刷新/);
});

test('并行页面、修改预览、取消、超时和手工维护不会让过期确认覆盖新值', async t => {
  const f = await fixture(t);
  await f.set();
  const version = (await f.view()).version;
  const first = (await f.preview(proposed)).proposal;
  const next = (await f.preview({ courtsNeeded: 3 })).proposal;
  await assert.rejects(f.save(first.id));
  await f.request({ action: 'cancel', proposalId: next.id });
  await assert.rejects(f.save(next.id));
  const a = (await f.preview(proposed)).proposal;
  const b = await f.request({ action: 'preview', version, session: 'second-session-001', preferences: { courtsNeeded: 4 } });
  await f.save(a.id);
  await assert.rejects(f.save(a.id));
  await assert.rejects(f.save(b.proposal.id, { session: 'second-session-001' }), /变|重新/);
  await assert.rejects(f.request({ action: 'preview', version, preferences: habits }));
  const pending = (await f.preview(habits)).proposal;
  const data = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  const profile = data.profiles[Object.keys(data.profiles)[0]];
  profile.courtsNeeded = 1;
  fs.writeFileSync(f.file, JSON.stringify(data));
  await assert.rejects(f.save(pending.id), /变|重新/);
  assert.equal((await f.view()).preferences.courtsNeeded, 1);
  const old = (await f.preview(habits)).proposal;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 6 * 60_000 });
  await assert.rejects(f.save(old.id), /失效|过期/);
  const stale = (await f.preview(habits)).proposal;
  await f.restart();
  await assert.rejects(f.save(stale.id));
  assert.equal((await f.view()).preferences.courtsNeeded, 1);
});

test('损坏的配置不覆盖，写入失败不泄漏文件内容、不丢旧偏好、不留临时文件', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.old, '{"mobile":"private-other"}');
  const version = (await f.view()).version;
  await assert.rejects(f.request({ action: 'import', version, belongsHere: true }), (error: Error) => !/private-|mobile/.test(error.message));
  await f.set();
  const raw = fs.readFileSync(f.file, 'utf8');
  const preview = await f.preview(proposed);
  const failure = t.mock.method(fs, 'renameSync', () => { throw new Error('private-location'); });
  await assert.rejects(f.save(preview.proposal.id), (error: Error) => /保存/.test(error.message) && !/private-/.test(error.message));
  failure.mock.restore();
  assert.equal(fs.readFileSync(f.file, 'utf8'), raw);
  assert.ok(!fs.readdirSync(f.config.DATA_DIR).some(x => x.endsWith('.tmp')));
  await assert.rejects(f.save(preview.proposal.id));
  fs.writeFileSync(f.file, '{"invalid": "private-broken"}');
  await assert.rejects(f.view(), (error: Error) => !error.message.includes('private-'));
  assert.equal((await f.header()).hasPreferences, false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{"invalid": "private-broken"}');
});

test('习惯对话只生成差异。取消、确认文字、含价指令和跨会话复用不写入或请求模型', async t => {
  const f = await fixture(t);
  await f.set();
  const calls = f.calls();
  const raw = fs.readFileSync(f.file, 'utf8');
  const view = await f.say('查看我的习惯');
  assert.equal(view.action, 'preferences');
  assert.deepEqual(view.data.preferences, habits);
  const change = await f.say('以后周末默认下午四点到六点');
  assert.deepEqual(change.data.proposal.next, proposed);
  assert.deepEqual(change.data.preferences, habits);
  const id = change.data.proposal.id;
  assert.equal(fs.readFileSync(f.file, 'utf8'), raw);
  assert.match((await f.say('取消修改')).text, /已取消/);
  await assert.rejects(f.save(id));
  const retry = await f.say('以后周末默认下午四点到六点');
  const prompt = await f.say('确认保存');
  assert.equal(prompt.action, 'text');
  await assert.rejects(f.save(retry.data.proposal.id));
  for (const content of ['以后周末也默认一块', '以后默认原价上限400元', '以后默认两块，直接扣卡', '以后周末默认8到10点']) {
    assert.equal((await f.say(content)).action, 'text', content);
  }
  assert.equal(fs.readFileSync(f.file, 'utf8'), raw);
  const remove = await f.say('忘掉我的常用场地');
  const { courts, ...remaining } = habits;
  assert.deepEqual(remove.data.proposal.next, remaining);
  assert.equal(fs.readFileSync(f.file, 'utf8'), raw);
  assert.deepEqual((await f.save(remove.data.proposal.id)).preferences, remaining);
  const clear = await f.say('忘掉所有订场偏好');
  assert.deepEqual(clear.data.proposal.next, {});
  assert.deepEqual((await f.save(clear.data.proposal.id)).preferences, {});
  assert.equal(f.calls(), calls);
  assert.deepEqual(f.requests, []);
});

test('按习惯办理只用当前范围，确认保存不修改手头的草稿，后续新需求才采用新值', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2099-12-15T09:00:00+08:00') });
  const f = await fixture(t);
  f.startModel();
  await f.set();
  const opening = { operation: 'new', date: '2099-12-19', mode: 'watch', watchText: '捡漏', usePreferences: true };
  const start = (id = session) => {
    f.answers.push(opening);
    return f.say('按习惯周六捡漏', id);
  };
  const original = await start();
  assert.equal(original.action, 'watch');
  assert.deepEqual(original.params.courts, habits.courts);
  assert.deepEqual(original.params.window, habits.weekendWindow);
  const note = await f.say('以后周末默认下午四点到六点');
  await f.save(note.data.proposal.id);
  assert.deepEqual(await f.mod.routes!['POST /api/agent/session'](
    { action: 'check', session, revision: original.revision }, new URL('http://localhost'), owner), { valid: true });
  const kept = await f.say('捡漏间隔改成15秒');
  assert.deepEqual(kept.params, { ...original.params, intervalMs: 15000 });
  const disabled = await f.say('这次不按习惯');
  assert.equal(disabled.action, 'ask');
  assert.doesNotMatch(disabled.summary ?? '', /B7|14:00|16:00|2 块/);
  assert.deepEqual((await f.view()).preferences, proposed);
  const later = await start('different-session-002');
  assert.deepEqual(later.params.window, proposed.weekendWindow);
  f.answers.push({ operation: 'new', date: '2099-12-19', mode: 'watch', watchText: '捡漏' });
  assert.equal((await f.say('周六捡漏', 'different-session-003')).action, 'ask');
  f.account('private-other');
  await f.refresh();
  assert.equal((await start('different-session-004')).action, 'ask');
  assert.equal(f.requests.length, 4);
  for (const body of f.requests) {
    assert.equal(body.tools.length, 10);
    assert.doesNotMatch(JSON.stringify(body.messages), /private-|B7|B6|B4|14:00|16:00|18:00|以后周末|proposal|accountKey|preferences\.local/);
    assert.doesNotMatch(JSON.stringify(body.tools), /savePreferences|updatePreferences|preferenceCommand|proposalId/);
  }
});

test('旧手写配置未经认领不自动启用，旧会话、账号失效、未绑定帐号不能借对话管理偏好', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.old, JSON.stringify(habits));
  f.startModel();
  f.answers.push({ operation: 'new', date: '2099-12-19', mode: 'watch', watchText: '捡漏', usePreferences: true });
  const question = await f.say('2099-12-19按老规矩捡漏');
  assert.equal(question.action, 'ask');
  assert.doesNotMatch(question.summary ?? '', /B7|B6|B4/);
  const noSession: any = await f.mod.reply([{ role:'user', content: '以后默认两块' }]);
  assert.equal(noSession.action, 'text');
  assert.match(noSession.text, /会话/);
  const command = await f.say('以后默认两块');
  const id = command.data.proposal.id;
  await f.mod.routes!['POST /api/agent/session']({ action: 'clear', session }, new URL('http://localhost'), owner);
  await assert.rejects(f.save(id));
  f.account(undefined);
  await f.refresh();
  const missing = await f.say('查看我的习惯');
  assert.equal(missing.action, 'text');
  assert.match(missing.text, /账号/);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.requests.length, 1);
});

test('缺少页面范围或带着旧标识不能在新账号查看或提出变更，写回原值也不能恢复旧提议', async t => {
  const f = await fixture(t);
  const old = (await f.preview(proposed)).proposal;
  const second = 'another-session-0001';
  for (const preferences of [habits, {}]) {
    const version = (await f.view()).version;
    const b = await f.request({ action:'preview', version, session:second, preferences });
    await f.save(b.proposal.id, { session:second });
  }
  await assert.rejects(f.save(old.id), /失效|变|重新/);
  assert.deepEqual((await f.view()).preferences, {});
  const stale = (await f.header()).agentScope;
  f.account('another-user');
  await f.refresh();
  await f.set();
  for (const agentScope of [undefined, stale]) {
    for (const content of ['查看我的习惯', '以后默认一块']) {
      const response: any = await f.mod.reply([{ role:'user', content }], session, {
        signal: new AbortController().signal, webSession: owner, agentScope,
      });
      assert.match(response.text, /刷新|失效/);
      assert.doesNotMatch(JSON.stringify(response), /B7|B6|B4|proposal|version/);
    }
  }
});

test('同句含临时收紧和长期设置时撤下旧卡，保留暂停、排除和预算核对，不能借习惯更新当前金额', async t => {
  const f = await fixture(t);
  f.startModel();
  await f.set();
  const raw = fs.readFileSync(f.file, 'utf8');
  for (const part of ['先别订了，以后周末默认一块', '这次不要B6，以后默认两块', '以后周末默认14-16点，本次原价上限降到300元',
    '这次不按习惯，以后默认两块']) {
    const id = 'preference-current-' + f.requests.length;
    f.answers.push({ operation:'new', mode:'watch', watchText:'捡漏', date:'2099-12-19', maxPrice:400, usePreferences:true });
    const original = await f.say('2099-12-19按老规矩，原价上限400元，捡漏', id);
    assert.equal(original.action, 'watch');
    const result = await f.say(part, id);
    assert.equal(result.action, 'ask', part);
    assert.match(result.text, /分开|单独/);
    await assert.rejects(f.mod.routes!['POST /api/agent/session']({ session:id, action:'check',
      revision:original.revision }, new URL('http://localhost'), owner), /失效/);
    const current = await f.say('现在记住了哪些条件？', id);
    assert.match(current.text, /2099-12-19/);
    assert.doesNotMatch(current.text, /捡漏/);
    if (part.includes('B6')) assert.match(current.text, /B7 › B4.*排除 B6/);
    if (part.includes('300')) {
      assert.match(current.text, /上限待确认/);
      assert.doesNotMatch(current.text, /400|300/);
    }
    if (part.includes('不按')) assert.doesNotMatch(current.text, /B7|B4|常用/);
  }
  assert.equal(fs.readFileSync(f.file, 'utf8'), raw);
  assert.equal(f.requests.length, 4);
});

test('禁止持久化的长期预算不会进入模型和本次草稿，临时忘掉习惯不清空手填条件', async t => {
  const f = await fixture(t);
  f.startModel();
  await f.set();
  f.answers.push({ operation:'new', mode:'watch', watchText:'捡漏', date:'2099-12-19', maxPrice:400, usePreferences:true });
  const original = await f.say('2099-12-19按老规矩，原价上限400元，捡漏');
  assert.equal(original.action, 'watch');
  for (const text of ['以后预算改为450元', '以后原价上限450元', '把我的长期偏好改为原价上限450元']) {
    const result = await f.say(text);
    assert.equal(result.action, 'text', text);
    assert.match(result.text, /不能|不保存/);
  }
  await f.say('这次忘掉我的常用场地');
  const current = await f.say('当前条件是什么？');
  assert.match(current.text, /2099-12-19.*400/);
  assert.doesNotMatch(current.text, /450/);
  assert.deepEqual((await f.view()).preferences, habits);
  assert.equal(f.requests.length, 1);
});
