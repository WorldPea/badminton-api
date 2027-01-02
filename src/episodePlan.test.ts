import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from './config.ts';
import { defineWrite } from './core/permission.ts';
import { createBookingAssistant } from './modules/badminton/agent/assistant.ts';
import { agentSettings } from './modules/badminton/agent/client.ts';
import type { AgentReads, AgentReply, SessionScope } from './modules/badminton/agent/types.ts';

const id = 'episode-plan-session';
const now = Date.parse('2026-12-22T09:00:00+08:00');
const config = DEFAULT_CONFIG;
const selected = { date: '2026-12-26', window: ['14:00','16:00'] as [string, string], courts: ['B4','B7'] };
const slots = { ...selected, courts: ['B7','B6','B4'], courtsNeeded: 2 };
const oldTask = { ...slots, operation: 'new', mode: 'watch', watchText: '捡漏', intervalSeconds: 15, maxPrice: 410 };
const request = '周六14到16点，按B7、B6、B4要两块，原价上限410元，捡漏，每15秒查一次';

function fixture() {
  let clock = now;
  const app = createBookingAssistant('plan', () => clock);
  const scope: SessionScope = { key: 'opaque-scope', active: () => true, canRestore: true };
  const calls = { model: 0, matrix: [] as string[], quote: 0 };
  const stock = { free: slots.courts };
  const writes = defineWrite({ name: '模拟写操作', rules: {}, run: () => assert.fail('不能写入') });
  const reads: AgentReads = {
    matrix: async date => {
      assert.throws(() => writes.authorize({}), /模型不能/);
      calls.matrix.push(date);
      return slots.courts.map(name => ({ name, capacity: 1, rowList: [14,15,16,17].map(h => ({
        startTime: h + ':00', endTime: h + 1 + ':00', inventory: Number(stock.free.includes(name)), inSell: 'AVALIABLE_FOR_SALE',
        price: 10000, originPrice: 10000, mergedCells: 1, commodityId: 'private-sku', reserveId: 'private-' + name + h,
        pieceId: h, lock: false, overdue: false, curUserOrder: null,
      })) }));
    },
    quote: async () => { calls.quote++; return 35000; },
  };
  const say = (content: string, args?: object) => app.reply(id, () => {
    assert.ok(args, '本地指令不应读取模型配置');
    return agentSettings({ baseUrl: 'https://offline.invalid', model: 'scripted', apiKey: 'private-test' });
  }, config, [{ role: 'user', content }], {
    scope, reads, readPreferences: () => ({ courts: slots.courts, courtsNeeded: 2, weekendWindow: selected.window }),
    send: async (_, init) => {
      calls.model++;
      assert.doesNotMatch(String(init?.body), /private-|opaque-scope|episode-plan-session/);
      const tool = { id: 'only', type: 'function', function: { name: 'planBooking', arguments: JSON.stringify(args) } };
      return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [tool] } }] });
    },
  });
  const context = () => app.getEpisodeContext!(id, config, scope);
  const check = async (input: typeof selected & { context?: string } = selected, source = reads, signal?: AbortSignal) =>
    app.previewEpisode!(id, config, scope, { context: await context(), ...input }, source, signal);
  return { app, stock, scope, reads, say, context, check, calls, advance: (ms: number) => { clock += ms; } };
}

function preview(reply: AgentReply) {
  assert.ok(reply.action === 'preview', JSON.stringify(reply));
  assert.doesNotMatch(JSON.stringify(reply), /private-|revision|confirm|cardPay|allowFullPrice|maxCardPayment|fast|allowSingleFallback|intervalMs|daysBefore|orderId/);
  return reply;
}

function denied(reply: AgentReply) {
  assert.ok(reply.action === 'ask' && reply.text, JSON.stringify(reply));
}

test('实际订到的场地只用于本次试算，不自动降块、替补、挂任务或调用模型', async () => {
  const f = fixture();
  const first = preview(await f.check());
  assert.deepEqual(first.params, { ...selected, courtsNeeded: 2 });
  assert.deepEqual(first.inventory?.selected, selected.courts);
  f.stock.free = ['B7','B6'];
  const miss = preview(await f.say('再查一下'));
  assert.equal(miss.inventory?.status, 'insufficient');
  assert.deepEqual(miss.params, first.params);
  assert.deepEqual(f.calls, { model: 0, matrix: [selected.date, selected.date], quote: 0 });
  assert.equal(createBookingAssistant('legacy').previewEpisode, undefined);
});

test('历史只能缩小当前选择，顺序以本次为准，保留当次上限并撤销旧卡和动作分支', async () => {
  const f = fixture();
  const opening = await f.say(request, oldTask);
  assert.ok(opening.action === 'watch' && opening.revision);
  const checked = preview(await f.check());
  assert.deepEqual(checked.params, { ...selected, courts: ['B7','B4'], courtsNeeded: 2, maxPrice: 410 });
  await assert.rejects(f.app.checkDraft!(id, config, f.scope, opening.revision), /失效/);
  denied(await f.say('间隔改成20秒'));
  const later = await f.say('改到周日', { operation:'modify', date:'2026-12-27' });
  assert.deepEqual(preview(later).params, { ...checked.params, date:'2026-12-27' });
  assert.equal(f.calls.model, 2);
});

test('明确的本次卡价条件仅参与重新报价，历史不能改变原价或产生扣卡授权', async () => {
  const f = fixture();
  const bookText = '整单卡价低于350元才订';
  await f.say('周六14到16点，按B7、B6、B4要两块，原价上限410元，' + bookText,
    { ...slots, operation:'new', mode:'book', bookText, maxPrice:410, cardMaxYuan:350, cardStrict:true });
  const checked = preview(await f.check());
  assert.equal(checked.params.maxPrice, 410);
  assert.equal(checked.inventory?.cardPrice, 35000);
  assert.match(checked.timing, /低于.*350.*未满足/);
  assert.equal(f.calls.quote, 2);
});

test('不接受日期、时段、块数、白名单或排除项冲突，失败后原有条件仍在', async () => {
  const f = fixture();
  const original = await f.say(request, oldTask);
  assert.equal(original.action, 'watch');
  await f.say('排除B6', { operation:'modify', excludeCourts:['B6'] });
  for (const patch of [
    { date: '2026-12-27' }, { window: ['16:00','18:00'] }, { courts: ['B4'] }, { courts:['A2','B4'] }, { courts:['B6','B4'] },
  ]) denied(await f.check({ ...selected, ...patch } as typeof selected));
  const summary = await f.say('当前条件是什么？');
  assert.ok(summary.action === 'text');
  assert.match(summary.text, /2026-12-26.*14:00.*B7.*B4.*排除 B6.*2 块.*410/);
  assert.deepEqual(f.calls.matrix, []);
});

test('本次只要指定区域或名单，混入历史指代仍按现有顺序取交集，不能恢复排除项', async () => {
  const f = fixture();
  await f.say(request, oldTask);
  const restrict = (text: string) => f.app.separateMemory!(id,config,f.scope,text,undefined,'请分开说明。');
  denied(await restrict('这次只要B区，按上次订到的来'));
  denied(await f.check({ ...selected, courts:['A2','A3'] }));
  denied(await restrict('排除B6，按上次订到的来'));
  denied(await restrict('按上次订到的来，这次只要B4、B6、B7、A2'));
  denied(await f.check({ ...selected, courts:['B4','B6'] }));
  assert.deepEqual(preview(await f.check()).params.courts, ['B7','B4']);
  assert.deepEqual(f.calls.matrix, [selected.date]);
});

test('本次习惯和未补齐的大致时段不能被历史覆盖', async () => {
  const f = fixture();
  await f.say('按习惯捡漏', { operation:'new', mode:'watch', watchText:'捡漏', usePreferences:true });
  denied(await f.check({ ...selected, window:['16:00','18:00'] }));
  denied(await f.check({ ...selected, courts:['B4'] }));
  denied(await f.check({ ...selected, courts:['B4','A2'] }));
  assert.deepEqual(f.calls.matrix, []);
  assert.deepEqual(preview(await f.check()).params.courts, ['B7','B4']);
  const g = fixture();
  await g.say('周六上午帮我订场', { operation:'new', mode:'book', date:selected.date, bookText:'帮我订场' });
  denied(await g.check());
  assert.deepEqual(g.calls.matrix, []);
});

test('未核准的预算、待选早晚时段都不能借实订经历完成，不能查询库存', async () => {
  const f = fixture();
  await f.say(request, oldTask);
  const choices = await f.say('改到周日8到10点', { operation:'modify', date:'2026-12-27', window:['20:00','22:00'] });
  assert.ok(choices.action === 'ask' && choices.options);
  const changed = { ...selected, date:'2026-12-27', window:['20:00','22:00'] as [string,string] };
  denied(await f.check(changed));
  await f.say('预算减50', { operation:'modify', maxPrice:-51 });
  await f.say('晚上');
  denied(await f.check(changed));
  assert.equal(f.calls.matrix.length, 0);
});

test('拒绝夹带金额、操作和订单标识，失效身份及已过时段不产生查询', async () => {
  const f = fixture();
  for (const patch of [
    { confirm: true }, { cardPay: true }, { maxPrice: 300 }, { cardMaxYuan: 340 }, { mode:'book' }, { orderId:'private-order' },
    { allowSingleFallback:true }, { courts:['B4','B4'] }, { courts:['B8'] }, { courts:[] }, { date:'2026-02-31' },
    { date:'2026-12-21' }, { window:['13:30','14:30'] }, { courts:['B7','B6','B4','A2','A3'] },
  ]) denied(await f.check({ ...selected, ...patch } as typeof selected));
  for (const scope of [{ ...f.scope, canRestore:false }, { ...f.scope, active: () => false }]) {
    await assert.rejects(f.app.getEpisodeContext!(id, config, scope), /失效/);
    denied(await f.app.previewEpisode!(id, config, scope, selected, f.reads));
  }
  assert.deepEqual(f.calls, { model: 0, matrix: [], quote: 0 });
});

test('查看记录不续会话，过期、清空、改价、跨范围均不能用旧确认覆盖新条件', async () => {
  const f = fixture();
  await f.say(request, oldTask);
  const stale = await f.context();
  await f.app.editMaxPrice(id, config, 350, f.scope);
  denied(await f.app.previewEpisode!(id, config, f.scope, { ...selected, context:stale }, f.reads));
  const current = await f.context();
  f.advance(29 * 60_000);
  assert.equal(await f.context(), current);
  f.advance(60_000);
  denied(await f.app.previewEpisode!(id, config, f.scope, { ...selected, context:current }, f.reads));
  await f.say(request, oldTask);
  const cleared = await f.context();
  await f.app.clear(id);
  denied(await f.app.previewEpisode!(id, config, f.scope, { ...selected, context:cleared }, f.reads));
  const fresh = await f.context();
  await f.say(request, oldTask);
  denied(await f.app.previewEpisode!(id, config, f.scope, { ...selected, context:fresh }, f.reads));
  const other = { ...f.scope, key:'other-scope' };
  denied(await f.app.previewEpisode!(id, config, other, { ...selected, context:await f.context() }, f.reads));
  assert.deepEqual(f.calls.matrix, []);
  const next = preview(await f.check());
  assert.equal(next.params.maxPrice, undefined);
});

test('查场失败保留最新的试算需求并撤销旧卡，停止时回滚且迟到查询不能改写会话', async () => {
  const f = fixture();
  const old = await f.say(request, oldTask);
  assert.ok(old.action === 'watch' && old.revision);
  await assert.rejects(f.check(selected, { ...f.reads, matrix:async () => { throw new Error('private-upstream'); } }),
    error => error instanceof Error && /已保留/.test(error.message) && !/private/.test(error.message));
  await assert.rejects(f.app.checkDraft!(id, config, f.scope, old.revision), /失效/);
  const again = preview(await f.say('再查一下'));
  assert.deepEqual(again.params.courts, ['B7','B4']);
  const g = fixture();
  await g.say(request, oldTask);
  const blocker = Promise.withResolvers<Awaited<ReturnType<AgentReads['matrix']>>>();
  const entered = Promise.withResolvers<void>();
  const stop = new AbortController();
  const running = g.check(selected, { ...g.reads, matrix: () => { entered.resolve(); return blocker.promise; } }, stop.signal);
  await entered.promise;
  stop.abort();
  await assert.rejects(running, { name:'AbortError' });
  const kept = await g.say('当前条件是什么？');
  blocker.resolve([]);
  assert.ok(kept.action === 'text' && /B7.*B6.*B4.*410.*捡漏/.test(kept.text));
});

test('已明确取消的时段、已刷新页面的旧确认、排队期间变化的条件都不能发起历史试算', async () => {
  const f = fixture();
  await f.say(request, oldTask);
  const before = await f.context();
  await f.app.restore!(id, config, f.scope);
  denied(await f.app.previewEpisode!(id, config, f.scope, { ...selected, context: before }, f.reads));
  const prior = await f.context();
  const change = f.say('排除B4', { operation:'modify', excludeCourts:['B4'] });
  const queued = f.app.previewEpisode!(id, config, f.scope, { ...selected, context:prior }, f.reads);
  await change;
  denied(await queued);
  assert.deepEqual(f.calls.matrix, []);
  const g = fixture();
  await g.say(request, oldTask);
  denied(await g.say('取消14到16点', { operation:'modify' }));
  denied(await g.check());
  assert.deepEqual(g.calls.matrix, []);
});

test('查询期间身份变化立即停止询价，不能留下旧范围的查询结果', async () => {
  const f = fixture();
  const bookText = '整单卡价不超过350元才订';
  await f.say('周六14到16点，按B7、B6、B4要两块，原价上限410元，' + bookText,
    { ...slots, operation:'new', mode:'book', bookText, maxPrice:410, cardMaxYuan:350 });
  const before = f.calls.quote;
  const result = await f.check(selected, { ...f.reads, matrix: async date => {
    f.scope.active = () => false;
    return f.reads.matrix(date);
  } });
  denied(result);
  assert.equal(f.calls.quote, before);
  f.scope.active = () => true;
  assert.equal(await f.app.restore!(id, config, f.scope), undefined);
});
