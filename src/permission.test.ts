import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { agentSettings, defineWrite, runAgent, ToolRegistry, type Permit } from './core/index.ts';

const rules = {
  order: { limit: true, denied: '未确认下单' },
  card: { needs: 'order', limit: true, within: 'order', denied: '未确认扣款' },
  fallback: { denied: '未同意备选方式' },
} as const;

/** done 记录写操作真正执行过几次，以及当时拿到的授权。 */
function fixture() {
  const done: unknown[] = [];
  const write = defineWrite({ name: '下单', rules, run: (input: string, granted) => { done.push([input, { ...granted }]); return input; } });
  return { done, write };
}

test('各授权项互相独立，限额只随对应的项出现', () => {
  const { write, done } = fixture();
  const cases = [
    [{ order: false, card: false, fallback: false }, {}],
    [{ order: 500, card: false, fallback: false }, { order: 500 }],
    [{ order: 500, card: 440, fallback: false }, { order: 500, card: 440 }],
    [{ order: 500, card: 500, fallback: true }, { order: 500, card: 500, fallback: true }],
    [{ order: false, card: false, fallback: true }, { fallback: true }],
  ] as const;
  for (const [claims, granted] of cases) {
    assert.equal(write.execute(write.authorize(claims), 'a'), 'a');
    assert.deepEqual(done.pop(), ['a', granted]);
  }
});

test('缺少前置项、限额越界或写法不对时不签发授权', () => {
  const { write } = fixture();
  assert.throws(() => write.authorize({ order: false, card: 440, fallback: false }), { message: '未确认扣款' });
  let computed = false;
  assert.throws(() => write.authorize({ order: false, card: () => { computed = true; return 440; }, fallback: false }), { message: '未确认扣款' });
  assert.equal(computed, false, '前置项无效时不计算限额');
  for (const limit of [501, 0, -1, 1.5, NaN, Infinity, '440', null, true, { valueOf: () => 1 }] as any[]) {
    for (const claim of [limit, () => limit]) {
      assert.throws(() => write.authorize({ order: 500, card: claim, fallback: false }), { message: '授权限额无效或超过上限。' }, String(limit));
    }
  }
  assert.throws(() => write.authorize({ order: Infinity, card: false, fallback: false }), /限额无效/);
  // @ts-expect-error 需要限额的项不能只写同意。
  assert.throws(() => write.authorize({ order: true, card: false, fallback: false }), /限额无效/);
  // @ts-expect-error 不需要限额的项只接受 true，请求里的字符串或数字不算同意。
  assert.throws(() => write.authorize({ order: 500, card: false, fallback: 'true' }), { message: '未同意备选方式' });
  // @ts-expect-error 不能把整个请求当成授权传进来。
  assert.throws(() => write.authorize({ order: 500, card: false, fallback: false, admin: true }), { message: '下单没有这个授权项。' });
  const strict = defineWrite({ name: '付款', rules: { pay: { required: true, denied: '未确认付款' } }, run: () => 'paid' });
  assert.throws(() => strict.authorize({ pay: false }), { message: '未确认付款' });
  // @ts-expect-error 每一项都要明确写出。运行时缺少的项按未授权处理。
  assert.throws(() => strict.authorize({}), { message: '未确认付款' });
});

test('只认请求自己写明的授权项，从原型继承的不算', () => {
  const { write, done } = fixture();
  const inherited = Object.create({ order: 40000, card: 30000, fallback: true });
  assert.deepEqual({ ...write.authorize(inherited).granted }, {});
  assert.throws(() => write.authorize(Object.assign(Object.create({ order: 40000 }), { card: 30000, fallback: false })), { message: '未确认扣款' });
  const strict = defineWrite({ name: '付款', rules: { pay: { required: true, denied: '未确认付款' } }, run: () => 'paid' });
  assert.throws(() => strict.authorize(Object.create({ pay: true })), { message: '未确认付款' });

  // 执行时读到的授权结果同样不受原型影响。
  const permit = write.authorize({ order: false, card: false, fallback: false });
  assert.equal(Object.getPrototypeOf(permit.granted), null);
  write.execute(permit, 'a');
  assert.deepEqual(done, [['a', {}]]);
});

test('工具返回自定义的可等待对象时，它的 then 也在受限范围内执行', async () => {
  const { write, done } = fixture();
  const claims = { order: 500, card: false, fallback: false } as const;
  const attempt = () => { try { return write.execute(write.authorize(claims), 'model'); } catch (error) { return (error as Error).message; } };
  const lazy = (value: () => unknown): any => ({ then: (resolve: (value: unknown) => void) => resolve(value()) });
  const denied = '模型不能授权或执行写操作。';
  for (const run of [() => lazy(() => ({ reply: attempt() })), () => lazy(() => lazy(() => ({ reply: attempt() }))), async () => lazy(() => ({ reply: attempt() }))]) {
    const registry = new ToolRegistry<void, any>('demo', [{ name: 'draft', level: 'confirm', description: '草稿', parameters, run }]);
    const session = registry.session();
    session.tools();
    assert.deepEqual(await session.execute({ name: 'draft', args: {} }, new AbortController().signal), { reply: denied });
    const send: typeof fetch = async () => Response.json({ choices: [{ message: { tool_calls: [{ id: 'a', type: 'function', function: { name: 'draft', arguments: '{}' } }] } }] });
    const raw = { instructions: '测试', tools: () => registry.session().tools(), execute: run };
    assert.equal(await runAgent(settings, [{ role: 'user', content: '订' }], raw, { send }), denied);
    const nested = { ...raw, execute: async () => ({ reply: lazy(attempt) }) };
    assert.equal(await runAgent(settings, [{ role: 'user', content: '订' }], nested, { send }), denied);
  }
  const text: typeof fetch = async () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: '好的' } }] });
  assert.equal(await runAgent<any>(settings, [{ role: 'user', content: '订' }], {
    instructions: '测试', tools: () => [], execute: async () => ({ reply: '' }), onText: () => lazy(attempt),
  }, { send: text }), denied);
  assert.deepEqual(done, []);
});

test('一份授权只能执行一次，失败或结果未知后也不能重试', async () => {
  const { write, done } = fixture();
  const permit = write.authorize({ order: 500, card: false, fallback: false });
  write.execute(permit, 'a');
  assert.throws(() => write.execute(permit, 'b'), { message: '下单的授权无效或已使用，请重新确认。' });
  assert.equal(done.length, 1);

  let sent = 0;
  const unknown = defineWrite({ name: '付款', rules: { pay: { required: true, denied: '未确认' } }, run: async () => { sent++; throw new Error('结果未知'); } });
  const once = unknown.authorize({ pay: true });
  const results = await Promise.allSettled([1, 2, 3].map(async () => unknown.execute(once, undefined)));
  assert.deepEqual(results.map(r => (r as PromiseRejectedResult).reason.message),
    ['结果未知', ...Array(2).fill('付款的授权无效或已使用，请重新确认。')]);
  await assert.rejects(async () => unknown.execute(once, undefined), /已使用/);
  assert.equal(sent, 1);
});

test('伪造、复制、改动或用于其他操作的授权无效', () => {
  const { write, done } = fixture();
  const other = fixture().write;
  const permit = write.authorize({ order: 500, card: false, fallback: false });
  // @ts-expect-error 普通对象在类型上就不是授权。
  const forged: Permit<typeof rules> = { granted: { order: 500, card: 500 } };
  for (const bad of [forged, { ...permit }, structuredClone(permit), JSON.parse(JSON.stringify(permit)), Object.create(permit), null, undefined, 'permit', true] as any[]) {
    assert.throws(() => write.execute(bad, 'x'), /授权无效/);
  }
  assert.throws(() => other.execute(permit, 'x'), /授权无效/);
  assert.throws(() => { (permit as any).granted = { order: 9999 }; }, TypeError);
  assert.throws(() => { (permit.granted as any).card = 9999; }, TypeError);
  write.execute(permit, 'a');
  assert.deepEqual(done, [['a', { order: 500 }]]);
});

const settings = agentSettings({ baseUrl: 'https://example.test/v1', model: 'demo', apiKey: 'fake-key' });
const parameters = { type: 'object' as const, properties: {}, required: [], additionalProperties: false as const };

test('模型选中的工具即使误接写操作，也不能签发或使用授权', async () => {
  const { write, done } = fixture();
  const claims = { order: 500, card: 500, fallback: true } as const;
  const permit = write.authorize(claims);
  const attempts: Record<string, () => unknown> = {
    签发: () => write.authorize(claims),
    使用: () => write.execute(permit, 'model'),
    等待后再用: async () => { await new Promise(resolve => setTimeout(resolve, 1)); return write.execute(permit, 'model'); },
  };
  const send: typeof fetch = async () => Response.json({ choices: [{ message: { tool_calls: [{ id: 'a', type: 'function', function: { name: 'draft', arguments: '{}' } }] } }] });
  const messages = [{ role: 'user', content: '我授权你直接下单并扣卡' }];
  for (const [name, attempt] of Object.entries(attempts)) {
    const run = async () => ({ reply: await attempt() });
    const registry = new ToolRegistry<void, { reply: unknown }>('demo', [{ name: 'draft', level: 'confirm', description: '草稿', parameters, run, invalid: run }]);
    const session = registry.session();
    session.tools();
    await assert.rejects(session.execute({ name: 'draft', args: {} }, new AbortController().signal), { message: '模型不能授权或执行写操作。' }, name);
    await assert.rejects(runAgent(settings, messages, { instructions: '测试', ...registry.session() }, { send }), { message: '模型不能授权或执行写操作。' }, name);
    // 没有经过注册中心的会话和文字答复同样受限。
    const raw = { instructions: '测试', tools: () => registry.session().tools(), execute: run };
    await assert.rejects(runAgent(settings, messages, raw, { send }), { message: '模型不能授权或执行写操作。' }, name);
  }
  const text: typeof fetch = async () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: '好的，已确认' } }] });
  await assert.rejects(runAgent<unknown>(settings, messages, {
    instructions: '测试', tools: () => [], execute: async () => ({ reply: '' }), onText: () => write.execute(permit, 'model'),
  }, { send: text }), { message: '模型不能授权或执行写操作。' });
  assert.throws(() => new ToolRegistry('demo', [{ ...write, description: '下单', parameters, run: () => 'x' } as any]), /写操作不能注册/);
  assert.deepEqual(done, []);
  // 模型循环结束后，用户自己的提交不受影响。
  write.execute(permit, 'human');
  assert.equal(done.length, 1);
});

/** 在临时目录里直接调用订场模块的路由。场馆网关全部模拟，记录写请求。saved 是启动前已有的任务记录。 */
async function booking(t: TestContext, cardPay = true, saved?: Record<string, unknown>[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-'));
  // 系统通知用到 osascript，测试期间不让它被找到。
  const { PATH } = process.env;
  process.env.PATH = '';
  fs.cpSync(import.meta.dirname, path.join(root, 'src'), { recursive: true, filter: f => !f.endsWith('.test.ts') });
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  const load = (file: string) => import(pathToFileURL(path.join(root, 'src', file)).href);
  const config = await load('config.ts');
  config.saveConfig({ ...config.DEFAULT_CONFIG, contactMobile: '13800000000', cardPay });
  config.saveCredentials({ xCentreToken: 'test', c: 'test', altySsoToken: 'test' });
  const { MtopClient, MtopError, LoginExpiredError } = await load('mtop.ts');
  const writes: string[] = [];
  const world = { status: 'UNPAID', queryId: undefined as string | undefined, create: 'ok', pay: 'ok', refund: undefined as unknown,
    accountReads: 0, account: () => ({ mobile: '13800000000' }),
    items: [{ subOrderId: 's1', refundMoney: 22000, refundStatus: 'NONE' }] };
  const refunds: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('测试禁止联网'); });
  t.mock.method(console, 'log', () => {});
  t.mock.method(MtopClient.prototype, 'call', async (api: string, _version: string, data: any) => {
    const name = api.split('.').at(-1)!;
    if (api.endsWith('user.my.info')) {
      world.accountReads++;
      return { data: world.account() };
    }
    if (api.endsWith('reserve.matrix.price')) return { data: { records: [{ name: 'B3', rowList: [{
      startTime: '14:00', endTime: '16:00', inventory: 1, price: 25000, commodityId: 'test', pieceId: 1, reserveId: 'test', inSell: 'AVALIABLE_FOR_SALE',
    }] }] } };
    if (name === 'checkSelectedPiece') return { data: { canReserve: true, orderPrice: { originPrice: 25000, discountedPrice: 25000 } } };
    if (api.endsWith('condition.check')) return { data: { isPass: true } };
    if (name === 'getTotalDiscountItems') return { data: { discountItems: [] } };
    if (name === 'optimumDiscountCalculate') return { data: { discountInOrderDetail: { originPrice: 25000, discountedPrice: 22000, discountItems: [{ discountType: 'CARDS', code: 'test' }] } } };
    if (name === 'queryById') {
      if (world.status === 'timeout') throw new Error('查单超时');
      return { data: { order: { orderId: world.queryId ?? data.orderId, status: world.status } } };
    }
    if (/refund/i.test(name) && name !== 'startRefund') return { data: { result: world.items } };
    writes.push(name);
    if (name === 'create') {
      if (world.create === 'timeout') throw new MtopError('系统超时', api, ['FAIL_SYS_HSF_TIMEOUT::服务超时']);
      return { data: { order: { orderId: 'fake', companyId: 1, status: 'UNPAID', price: 25000 } }, raw: {} };
    }
    if (name === 'startCardPay') {
      if (world.pay === 'timeout') throw new MtopError('系统超时', api, ['FAIL_SYS_HSF_TIMEOUT::服务超时']);
      return { data: { status: 'PAID', payment: 22000 } };
    }
    if (name === 'close') return { data: { result: true } };
    if (name === 'startRefund') {
      refunds.push(data.subOrderIdList);
      if (world.refund === 'timeout') throw new MtopError('系统超时', api, ['FAIL_SYS_HSF_TIMEOUT::服务超时']);
      const receipts = world.items.filter(item => item.refundStatus === 'NONE').map((item, i) => ({
        refundId: 'r' + (i + 1), amount: item.refundMoney, status: 'PROCESSING', subOrderId: item.subOrderId,
      }));
      return { data: { result: world.refund ?? receipts } };
    }
    throw new Error(api);
  });
  const file = path.join(root, 'data/tasks.json');
  if (saved) fs.writeFileSync(file, JSON.stringify(saved));
  const mod = (await load('modules/badminton.ts')).createBadmintonModule();
  const runtime = mod.prepare();
  runtime.start();
  const post = async (route: string, body: Record<string, unknown>) => mod.routes['POST /api/' + route](body, new URL('http://localhost/'));
  const get = async (route: string) => mod.routes['GET /api/' + route.split('?')[0]]({}, new URL('http://localhost/api/' + route));
  const tasks = (): any[] => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  const clear = async () => {
    for (const { id, status } of tasks()) if (['waiting', 'running'].includes(status)) await post('task/cancel', { id });
    writes.length = 0;
  };
  t.after(async () => {
    await clear();
    runtime.stop();
    runtime.release();
    process.env.PATH = PATH;
    await new Promise(resolve => setTimeout(resolve, 550));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { post, get, writes, refunds, tasks, clear, world, config, LoginExpiredError, runForModel: (await load('core/permission.ts')).runForModel };
}
const base = { date: '2099-12-19', window: ['14:00', '16:00'], courts: ['B3'], courtsNeeded: 1, confirm: true, maxPrice: 250 };

test('每次新增定时任务只查一次账号，登录过期不能凭旧缓存挂单', async t => {
  const { post, tasks, world, writes, LoginExpiredError } = await booking(t);
  await post('task', base);
  assert.equal(world.accountReads, 1);
  assert.ok(tasks()[0].accountKey);
  world.account = () => { throw new LoginExpiredError('test', ['SESSION_EXPIRED::private-user']); };
  await assert.rejects(post('task', { ...base, date: '2099-12-20', mode: 'release' }), { name: 'LoginExpiredError' });
  assert.equal(world.accountReads, 2);
  assert.equal(tasks().length, 1);
  assert.deepEqual(writes, []);
});

test('定时试算也当场核验登录态，不增加任务授权或保存账号', async t => {
  const { post, tasks, world, writes } = await booking(t);
  const dry = { ...base, confirm: false };
  await post('task', dry);
  assert.equal(world.accountReads, 1);
  assert.equal(tasks()[0].accountKey, undefined);
  assert.equal(tasks()[0].confirm, false);
  world.account = () => { throw new Error('private-session'); };
  await assert.rejects(post('task', dry), error => {
    assert.match((error as Error).message, /登录|账号/);
    assert.doesNotMatch((error as Error).message, /private-/);
    return true;
  });
  assert.equal(tasks().length, 1);
  assert.deepEqual(writes, []);
});

test('挂任务时实际账号与凭据绑定不符或核验期间换了登录态，拒绝保存', async t => {
  const { post, tasks, config, world, writes } = await booking(t);
  config.saveCredentials({ ...config.loadCredentials(), accountKey: 'private-other' });
  await assert.rejects(post('task', base), /账号/);
  config.saveCredentials({ xCentreToken: 'current', c: 'test', altySsoToken: '' });
  world.account = () => {
    config.saveCredentials({ xCentreToken: 'replacement', c: 'test', altySsoToken: '' });
    return { mobile: '13800000000' };
  };
  await assert.rejects(post('task', base), /登录态/);
  assert.deepEqual(tasks(), []);
  assert.deepEqual(writes, []);
});

test('已有定时任务的原位调整与只探路捡漏不追加账号探测', async t => {
  const { post, world, writes } = await booking(t);
  const plan = { ...base, zoneFirst: true, fast: true, courts: ['B3', 'B4'] };
  const { task } = await post('task', plan);
  const adjusted = await post('task', { ...plan, replaceId: task.id, courtsNeeded: 2, allowSingleFallback: true });
  assert.equal(adjusted.task.id, task.id);
  const watch = await post('task', { ...base, confirm: false, mode: 'watch' });
  assert.equal(watch.task.mode, 'watch');
  assert.equal(world.accountReads, 1);
  assert.deepEqual(writes, []);
});

test('网页修改默认条件不覆盖扩展字段，不允许非法字段或类型破坏原配置', async t => {
  const { post, config } = await booking(t);
  const current = config.loadConfig();
  config.saveConfig({ ...current, plan: { ...current.plan, extra: true }, release: { ...current.release, extra: 3 } });
  const initial = fs.readFileSync(config.CONFIG_PATH, 'utf8');
  for (const patch of [
    { windows: [['10:00', '10:00']] }, { windows: '10:00' }, { courts: ['B7'], courtsNeeded: 2 },
    { courts: ['B7',' B7 '], courtsNeeded: 2 }, { courtsNeeded: '2' }, { courtsNeeded: [1] }, { courtsNeeded: null }, { daysBefore: 15 },
    { daysBefore: false }, { time: '25:00:00' }, { contactMobile: 'invalid' },
  ]) {
    await assert.rejects(post('config', patch));
    assert.equal(fs.readFileSync(config.CONFIG_PATH, 'utf8'), initial);
  }
  assert.equal((await post('config', { time: '07:20' })).config.release.time, '07:20:00');
  const saved = await post('config', { windows: [['10:00', '12:00']], courts: ['B7'], courtsNeeded: 1, time: '07:00:35', daysBefore: 2 });
  assert.deepEqual(config.loadConfig().plan, { windows: [['10:00', '12:00']], courts: ['B7'], courtsNeeded: 1, extra: true });
  assert.equal(config.loadConfig().release.extra, 3);
  assert.equal(saved.config.release.time, '07:00:35');
  assert.equal(saved.config.cardPay, true);
});

test('网页试算与建单共用日期校验，挂任务时只转换一次整单和扣款上限', async t => {
  const { post, writes, tasks } = await booking(t);
  await assert.rejects(post('preview', { ...base, date: '2099-02-31' }), /日期/);
  await assert.rejects(post('task', { ...base, mode: 'watch', until: '2099-02-31T09:00' }), /日期|截止/);
  for (const mode of ['watch', 'release']) {
    for (const cap of [500.01, 499.999]) {
      await assert.rejects(post('task', { ...base, mode, maxPrice: cap }), /金额/);
    }
    const { task } = await post('task', { ...base, mode, maxPrice: 500, cardPay: true, maxCardPayment: 499.99 });
    const saved = tasks().find(t => t.id === task.id);
    assert.equal(saved.maxPrice, 50000);
    assert.equal(saved.maxCardPayment, 49999);
    await post('task/cancel', { id: task.id });
  }
  assert.deepEqual(writes, []);
});

test('建单、扣卡和原价回退分别授权，拒绝时的提示和先后不变', async t => {
  const { post, writes, tasks } = await booking(t);
  const card = { cardPay: true, maxCardPayment: 220 };
  const cases: [string, Record<string, unknown>, string][] = [
    ['book', { confirm: undefined, date: 'x' }, '未确认建单'],
    ['book', { confirm: 'true' }, '未确认建单'],
    ['task', { confirm: 'true' }, 'confirm 必须是布尔值'],
    ['task', { cardPay: 1, maxPrice: 0 }, 'cardPay 必须是布尔值'],
    ['task', { ...card, confirm: false }, '储值卡支付未启用或未确认建单'],
    ['task', { ...card, confirm: false, maxPrice: 0 }, '金额无效或超过上限'],
    ['task', { ...card, confirm: false, maxCardPayment: 'x' }, '储值卡支付未启用或未确认建单'],
    ['task', { allowFullPrice: false }, '未选择可用的付款方式'],
    ...['book', 'task'].flatMap((route): [string, Record<string, unknown>, string][] => [
      [route, { maxPrice: 500.01 }, '金额无效或超过上限'],
      [route, { maxPrice: '250' }, '金额格式错误'],
      [route, { cardPay: true }, '金额格式错误'],
      [route, { ...card, maxCardPayment: 250.01 }, '金额无效或超过上限'],
      [route, { ...card, maxCardPayment: 0 }, '金额无效或超过上限'],
    ]),
  ];
  for (const [route, patch, message] of cases) await assert.rejects(post(route, { ...base, ...patch }), { message }, route + JSON.stringify(patch));
  assert.deepEqual(writes, []);
  assert.deepEqual(tasks(), []);
});

test('系统没有启用储值卡时，用户同意扣卡也不能授权', async t => {
  const { post, writes, tasks } = await booking(t, false);
  for (const route of ['book', 'task']) {
    await assert.rejects(post(route, { ...base, cardPay: true, maxCardPayment: 220 }), { message: '储值卡支付未启用或未确认建单' });
  }
  assert.deepEqual([writes, tasks()], [[], []]);
});

test('任务只保存本次授权过的项，未确认建单的任务只探路', async t => {
  const { post, tasks, clear, writes } = await booking(t);
  const cases: [Record<string, unknown>, unknown[]][] = [
    [{ confirm: false }, [false, 25000, false, undefined, true]],
    [{}, [true, 25000, false, undefined, true]],
    [{ maxCardPayment: 220 }, [true, 25000, false, undefined, true]],
    [{ cardPay: true, maxCardPayment: 220 }, [true, 25000, true, 22000, false]],
    [{ cardPay: true, maxCardPayment: 250, allowFullPrice: true }, [true, 25000, true, 25000, true]],
  ];
  for (const mode of ['release', 'watch']) for (const [patch, expected] of cases) {
    const { task } = await post('task', { ...base, mode, ...patch });
    const { confirm, maxPrice, cardPay, maxCardPayment, allowFullPrice, accountKey } = tasks().find(saved => saved.id === task.id);
    assert.deepEqual([confirm, maxPrice, cardPay, maxCardPayment, allowFullPrice], expected, mode + JSON.stringify(patch));
    assert.equal(Boolean(accountKey), confirm);
    await clear();
  }
  assert.deepEqual(writes, []);
});

test('立即建单按授权决定是否扣卡，卡价超过扣款上限时只有同意原价才建单', async t => {
  const { post, writes } = await booking(t);
  const card = { cardPay: true, maxCardPayment: 220 };
  for (const [i, [patch, expected]] of ([
    [{}, ['create']], [card, ['create', 'startCardPay']], [{ ...card, maxCardPayment: 219, allowFullPrice: true }, ['create']],
  ] as [Record<string, unknown>, string[]][]).entries()) {
    writes.length = 0;
    const { order } = await post('book', { ...base, ...patch, date: `2099-12-0${i + 1}` });
    assert.equal(order.orderId, 'fake');
    assert.deepEqual(writes, expected, JSON.stringify(patch));
  }
  writes.length = 0;
  await assert.rejects(post('book', { ...base, ...card, maxCardPayment: 219 }), /未授权原价建单/);
  assert.deepEqual(writes, []);
});

test('建单或支付结果未知时停止，重新提交也不会再次建单或扣款', async t => {
  const { post, get, writes, world, tasks, config } = await booking(t);
  world.create = 'timeout';
  await assert.rejects(post('book', base), /没拿到结果.*请到小程序/);
  world.create = 'ok';
  for (const route of ['book', 'task']) await assert.rejects(post(route, base), /请先核对原任务/);
  assert.deepEqual(writes, ['create']);

  writes.length = 0;
  world.pay = 'timeout';
  const paid = { ...base, date: '2099-12-18', cardPay: true, maxCardPayment: 220 };
  assert.equal((await post('book', paid)).paymentUnknown, true);
  for (const route of ['book', 'task']) await assert.rejects(post(route, paid), /请先核对原任务/);
  const original = fs.readFileSync(config.ORDER_LOG_PATH, 'utf8');
  assert.equal(JSON.parse(original).cardPay.unknown, true);
  const saved = () => tasks().find(t => t.orderId === 'fake');
  const logs = saved().logs;
  world.status = 'timeout';
  await assert.rejects(get('order?id=fake'), /查单超时/);
  world.status = 'PAID';
  world.queryId = 'fake';
  for (const route of ['order', 'refund/preview']) await assert.rejects(get(route + '?id=another'), /订单号/);
  assert.equal(saved().paymentUnknown, true);
  world.queryId = undefined;
  await get('order?id=fake');
  assert.equal(saved().paymentUnknown, false);
  assert.deepEqual(saved().logs, logs);
  assert.equal(fs.readFileSync(config.ORDER_LOG_PATH, 'utf8'), original);
  await assert.rejects(post('book', paid), /请先核对原任务/);
  assert.deepEqual(writes, ['create', 'startCardPay']);
});

test('取消订单、退款和取消任务都要指明对象，每次提交只执行一种写操作', async t => {
  const { post, writes, world, tasks } = await booking(t);
  for (const orderId of [undefined, null, '']) await assert.rejects(post('cancel', { orderId }), { message: '缺 orderId' });
  assert.deepEqual(await post('cancel', { orderId: 'o1' }), { action: 'closed', message: '已取消未支付订单 o1，场次已释放' });
  assert.deepEqual(writes.splice(0), ['close']);
  world.status = 'PAID';
  assert.equal((await post('cancel', { orderId: 'o1', action: 'refund', subOrderIds: ['s1'], refundMoney: 22000 })).message, '退款已受理 r1：¥220，处理中');
  assert.deepEqual(writes.splice(0), ['startRefund']);
  world.status = 'CLOSED';
  await assert.rejects(post('cancel', { orderId: 'o1' }), { message: '订单状态 CLOSED，无法取消' });

  await post('task', { ...base, confirm: false });
  for (const id of [undefined, '', 'other']) await assert.rejects(post('task/cancel', { id }), { message: '没有这个任务' });
  assert.equal((await post('task/cancel', { id: tasks()[0].id })).task.status, 'cancelled');
  assert.deepEqual(writes, []);
});

test('取消和退款只执行用户确认的那一种，场次或金额变化后要求重新核对', async t => {
  const { post, writes, refunds, world } = await booking(t);
  const refund = { orderId: 'o1', action: 'refund', subOrderIds: ['s1', 's2'], refundMoney: 33000,
    refundItems: [{ subOrderId: 's1', refundMoney: 22000 }, { subOrderId: 's2', refundMoney: 11000 }] };
  const item = (subOrderId: string, refundMoney: number, refundStatus = 'NONE') => ({ subOrderId, refundMoney, refundStatus });
  const items = [item('s1', 22000), item('s2', 11000), item('s0', 5000, 'FULLY')];
  world.items = items;

  // 确认的是退款，订单还没付款。
  await assert.rejects(post('cancel', refund), /未取消也未退款.*重新核对/);
  assert.equal((await post('cancel', { orderId: 'o1', action: 'close' })).action, 'closed');
  assert.deepEqual(writes.splice(0), ['close']);

  // 确认的是取消未付订单，提交前已经付款。
  world.status = 'PAID';
  await assert.rejects(post('cancel', { orderId: 'o1', action: 'close' }), /未取消也未退款.*重新核对/);
  // 旧页面没有说明动作，只能关闭未付订单。
  await assert.rejects(post('cancel', { orderId: 'o1' }), /未申请退款.*刷新页面/);

  for (const changed of [
    [item('s1', 15000), item('s2', 18000)],
    [item('s1', 11000), item('s2', 11000)], [item('s1', 22000), item('s2', 11001)], [item('s1', 33000)],
    [item('s1', 22000), item('s1', 11000)], [item('s1', 22000), item('s3', 11000)], [...items, item('s3', 0)], [item('s1', 33000), item('s2', 11000, 'PROCESSING')],
  ]) {
    world.items = changed;
    await assert.rejects(post('cancel', refund), /未申请退款.*重新核对/, JSON.stringify(changed));
  }
  world.items = [item('s1', 22000, 'PROCESSING')];
  await assert.rejects(post('cancel', refund), { message: '没有可退的子订单' });

  world.items = items;
  for (const patch of [{ action: 'cancel' }, { action: ['refund'] }, { action: null }, { action: 'close' }, { action: undefined },
    { refundItems: undefined }, { refundItems: [] }, { refundItems: null }, { refundItems: [null, null] },
    { refundItems: [refund.refundItems[0], refund.refundItems[0]] },
    { refundItems: [refund.refundItems[0], { subOrderId: 's2', refundMoney: '11000' }] },
    { subOrderIds: undefined }, { subOrderIds: [] }, { subOrderIds: 's1' }, { subOrderIds: ['s1', 's1'] }, { subOrderIds: [['s1'], 's2'] },
    { refundMoney: undefined }, { refundMoney: null }, { refundMoney: '33000' }, { refundMoney: [33000] }, { refundMoney: 330 }]) {
    await assert.rejects(post('cancel', { ...refund, ...patch }), Error, JSON.stringify(patch));
  }
  assert.deepEqual([writes, refunds], [[], []]);

  assert.equal((await post('cancel', { ...refund, subOrderIds: ['s2', 's1'] })).action, 'refunded');
  assert.deepEqual([writes, refunds], [['startRefund'], [['s1', 's2']]]);
});

test('退款申请发出后没有明确结果，不自动重发，提示先核对', async t => {
  const { post, writes, world } = await booking(t);
  const refund = { orderId: 'o1', action: 'refund', subOrderIds: ['s1'], refundMoney: 22000 };
  world.status = 'PAID';
  for (const result of ['timeout', []]) {
    world.refund = result;
    await assert.rejects(post('cancel', refund), /退款申请已发出.*核对.*不要重复提交/, JSON.stringify(result));
    assert.deepEqual(writes.splice(0), ['startRefund'], JSON.stringify(result));
  }
});

test('失败或混合回执不报全部受理，错误信息不透传平台原文', async t => {
  const { post, world, writes } = await booking(t);
  world.status = 'PAID';
  const refund = { orderId: 'o1', action: 'refund', subOrderIds: ['s1'], refundMoney: 22000 };
  const refundItems = [{ subOrderId: 's1', refundMoney: 22000 }];
  const failed = { subOrderId: 's1', amount: 0, status: 'FAILED', failureMessage: 'private-message' };
  const check = async () => {
    await assert.rejects(post('cancel', { ...refund, refundItems }), (err: Error) => {
      assert.match(err.message, /退款失败.*核对.*不要重复提交/);
      assert.doesNotMatch(err.message, /退款已受理|private-message/);
      return true;
    });
    assert.deepEqual(writes.splice(0), ['startRefund']);
  };
  world.refund = [failed];
  await check();
  world.items.push({ subOrderId: 's2', refundMoney: 11000, refundStatus: 'NONE' });
  refund.subOrderIds.push('s2');
  refund.refundMoney += 11000;
  refundItems.push({ subOrderId: 's2', refundMoney: 11000 });
  world.refund = [{ refundId: 'r2', subOrderId: 's2', amount: 11000, status: 'PROCESSING' }, failed];
  await check();
});

test('退款回执须逐笔对应实时报价，允许乱序，缺笔、多笔、金额错配和未知状态都要求核对', async t => {
  const { post, world, writes } = await booking(t);
  world.status = 'PAID';
  world.items.push({ subOrderId: 's2', refundMoney: 11000, refundStatus: 'NONE' });
  const refund = { orderId: 'o1', action: 'refund', subOrderIds: ['s1', 's2'], refundMoney: 33000,
    refundItems: [{ subOrderId: 's1', refundMoney: 22000 }, { subOrderId: 's2', refundMoney: 11000 }] };
  const first = { refundId: 'r1', subOrderId: 's1', amount: 22000, status: 'PROCESSING' };
  const second = { refundId: 'r2', subOrderId: 's2', amount: 11000, status: 'SUCCESS', failureMessage: null };
  for (const receipts of [
    [first], [first, first], [first, second, second], [first, { ...second, subOrderId: 's3' }],
    [{ ...first, amount: 11000 }, { ...second, amount: 22000 }], [first, { ...second, amount: '11000' }],
    [first, { ...second, status: 'UNKNOWN' }], [first, { ...second, failureMessage: 'private-message' }],
    ...[0, -1, '0', '-1'].map(refundId => [first, { ...second, refundId }]),
    [first, { ...second, refundId: '' }], [first, { ...second, subOrderId: ['s2'] }], [first, null], { result: [first, second] },
  ]) {
    world.refund = receipts;
    await assert.rejects(post('cancel', refund), (err: Error) => {
      assert.match(err.message, /核对.*不要重复提交/);
      assert.doesNotMatch(err.message, /退款已受理|private-message/);
      return true;
    });
    assert.deepEqual(writes.splice(0), ['startRefund']);
  }
  world.refund = [second, first];
  const result = await post('cancel', refund);
  assert.equal(result.action, 'refunded');
  assert.deepEqual(result.refunds, [second, first]);
  assert.match(result.message, /平台返回成功.*处理中/);
  assert.deepEqual(writes, ['startRefund']);
});

test('退款不会向网关提交占位子单编号，正常的数字编号可和字符串回执核对', async t => {
  const { post, world, writes } = await booking(t);
  world.status = 'PAID';
  const refund = (id: number) => {
    Object.assign(world.items[0], { subOrderId: id });
    return post('cancel', { orderId: 'o1', action: 'refund', subOrderIds: [String(id)], refundMoney: 22000 });
  };
  for (const id of [0, -1]) await assert.rejects(refund(id), /未申请退款/);
  assert.deepEqual(writes, []);
  world.refund = [{ subOrderId: '2', refundId: 42, status: 'PROCESSING', amount: 22000 }];
  assert.equal((await refund(2)).action, 'refunded');
  assert.deepEqual(writes, ['startRefund']);
});

test('确认建单必须写明本次的日期、时段、场地、块数和原价上限，只探路仍可用默认值', async t => {
  const { post, writes, tasks, clear } = await booking(t);
  const names = { date: '日期', window: '时段', courts: '场地', courtsNeeded: '块数', maxPrice: '原价上限' };
  for (const route of ['book', 'task']) for (const mode of route === 'task' ? ['release', 'watch'] : [undefined]) {
    for (const [field, name] of Object.entries(names)) for (const value of [undefined, null]) {
      await assert.rejects(post(route, { ...base, mode, [field]: value }), field === 'date' ? /日期/ : new RegExp('须写明.*' + name), `${route} ${mode} ${field}`);
    }
    await assert.rejects(post(route, { date: base.date, confirm: true, mode }), /须写明.*时段、场地、块数、原价上限/);
    await assert.rejects(post(route, { ...base, mode, maxPrice: undefined, cardPay: true, maxCardPayment: 215 }), /须写明.*原价上限/);
  }
  assert.deepEqual([writes, tasks()], [[], []]);

  const { task } = await post('task', { date: base.date });
  assert.deepEqual([task.confirm, task.cardPay, task.maxPrice, task.plan.courtsNeeded], [false, false, 50000, 2]);
  await clear();
});

test('写接口的标识、日期和模式只接受字符串，数组和对象不能变成合法值', async t => {
  const { post, writes, tasks } = await booking(t);
  const odd = (value: unknown) => [[value], { toString: () => value }, true];
  const until = '2099-12-17T09:00';
  const cases: [string, Record<string, unknown>][] = [
    ...odd(base.date).flatMap((date): [string, Record<string, unknown>][] => [['book', { ...base, date }], ['task', { ...base, date }]]),
    ...odd('watch').map((mode): [string, Record<string, unknown>] => ['task', { ...base, mode, until }]),
    ...odd(until).map((value): [string, Record<string, unknown>] => ['task', { ...base, mode: 'watch', until: value }]),
    ...odd('13800000000').flatMap((mobile): [string, Record<string, unknown>][] => [['book', { ...base, mobile }], ['task', { ...base, mobile }]]),
    ...odd('07:00:00').map((at): [string, Record<string, unknown>] => ['task', { ...base, at }]),
    ...odd(2).map((daysBefore): [string, Record<string, unknown>] => ['task', { ...base, daysBefore }]),
    ...odd('o1').map((orderId): [string, Record<string, unknown>] => ['cancel', { orderId }]),
    ...odd('13800000000').map((contactMobile): [string, Record<string, unknown>] => ['config', { contactMobile }]),
    ...odd('07:00:00').map((time): [string, Record<string, unknown>] => ['config', { time }]),
  ];
  for (const [route, body] of cases) await assert.rejects(post(route, body), Error, route + JSON.stringify(body));
  assert.deepEqual([writes, tasks()], [[], []]);

  const { task } = await post('task', { ...base, confirm: false });
  for (const id of odd(task.id)) for (const route of ['task/cancel', 'task/remove']) await assert.rejects(post(route, { id }), Error, route);
  assert.equal(tasks()[0].status, 'waiting');
});

const old = (id: string, extra: Record<string, unknown>) => ({
  id, createdAt: 1, date: '2099-12-19', plan: { windows: [['14:00', '16:00']], courts: ['B3'], courtsNeeded: 1 }, mobile: '13800000000',
  mode: 'release', releaseAt: 1, releaseText: '', confirm: true, cardPay: false, allowFullPrice: true, maxPrice: 25000,
  timeoutMs: 1000, intervalMs: 300, attempts: 0, logs: [], ...extra,
});

test('移除任务不能代替取消，结果未知的任务须确认核对过才能移除', async t => {
  const { post, get, tasks, writes, world, runForModel } = await booking(t, true, [
    old('sent', { status: 'failed', creatingAt: 1, message: '建单请求已发出但没拿到结果' }),
    old('paying', { date: '2099-12-18', status: 'success', orderId: 'o2', paymentUnknown: true }),
    old('checked', { date: '2099-12-17', status: 'success', orderId: 'o3', paymentUnknown: true }),
    old('missed', { status: 'failed', message: '没抢到' }),
    old('placed', { date: '2099-12-16', status: 'success', orderId: 'o4', creatingAt: 1 }),
  ]);
  const ids = () => tasks().filter(task => !task.hidden).map(task => task.id).sort();

  const { task } = await post('task', { ...base, date: '2099-12-20' });
  for (const body of [{ id: task.id }, { id: task.id, verified: true }]) await assert.rejects(post('task/remove', body), /先取消/);
  assert.equal(tasks().find(saved => saved.id === task.id).status, 'waiting');
  // 误接到模型工具时，移除和取消一样被拦下。
  for (const route of ['task/cancel', 'task/remove']) {
    await assert.rejects(runForModel(() => post(route, { id: route === 'task/remove' ? 'missed' : task.id })), { message: '模型不能授权或执行写操作。' });
  }
  await post('task/cancel', { id: task.id });
  assert.deepEqual(await post('task/remove', { id: task.id }), { ok: true });

  for (const id of ['sent', 'paying', 'checked']) for (const verified of [undefined, false]) {
    await assert.rejects(post('task/remove', { id, verified }), /结果未知.*核对/, id);
  }
  for (const verified of ['true', 1, ['true'], null]) await assert.rejects(post('task/remove', { id: 'sent', verified }), Error, String(verified));
  assert.deepEqual(ids(), ['checked', 'missed', 'paying', 'placed', 'sent']);
  await assert.rejects(post('book', base), /请先核对原任务/);

  // 普通已结束任务不需要额外确认，服务端查到付款结果后也不再算未知。
  for (const id of ['missed', 'placed']) assert.deepEqual(await post('task/remove', { id }), { ok: true });
  world.status = 'PAID';
  await get('refund/preview?id=o3');
  assert.equal(tasks().find(t => t.id === 'checked').paymentUnknown, false);
  await post('task/remove', { id: 'checked' });
  for (const id of ['sent', 'paying']) await post('task/remove', { id, verified: true });
  assert.deepEqual(ids(), []);
  // 有订单号的记录只是隐藏，同日保护还在。
  for (const date of ['2099-12-16', '2099-12-17', '2099-12-18']) await assert.rejects(post('book', { ...base, date }), /请先核对原任务/);
  for (const id of ['', undefined]) await assert.rejects(post('task/remove', { id }), { message: '没有这个任务' });
  assert.deepEqual(await post('task/remove', { id: 'gone' }), { ok: true });
  assert.deepEqual(writes, []);
});
