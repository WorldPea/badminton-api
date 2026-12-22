import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { test, type TestContext } from 'node:test';
import { conversationTools } from './modules/badminton/agent/conversation.ts';
import { availableTools, bookingTools } from './modules/badminton/agent/tools.ts';
import type { AgentReply, BookingTurn, Inventory, ToolName, ToolOutcome, Workflow } from './modules/badminton/agent/types.ts';
import { agentReply } from './modules/badminton/agent/index.ts';
import { agentSettings, runAgent, ToolRegistry, ToolRejectedError, type ToolParameters, type ToolSpec } from './core/index.ts';
import { safeParameters } from './mcp/schema.ts';
import { createKnowledgeModule } from './modules/knowledge.ts';
import { createMcpModule } from './modules/mcp.ts';

// 由迁移到注册中心之前的代码（提交 06c6675）生成，一行一个工具。
// 只有确实要改变发给模型的定义时，才按失败信息修改对应的行和散列。
const snapshot = JSON.parse(fs.readFileSync(new URL('./registry.snapshot.json', import.meta.url), 'utf8'));
const { signal } = new AbortController();
const settings = agentSettings({ baseUrl: 'https://example.test/v1', model: 'demo', apiKey: 'fake-key' });
const found = (status: Inventory['status'], cardPrice?: number | null): Inventory => ({ status, cardPrice, available: [], selected: [] });

test('订场各轮的工具 JSON 与迁移前逐字节一致', () => {
  const rounds: Record<string, Inventory | undefined> = {
    首轮: undefined, 数量充足: found('available'), 已有卡价: found('available', 44000),
    数量不足: found('insufficient'), 尚未开售: found('notOnSale'), 超出上限: found('overBudget'),
  };
  assert.deepEqual(Object.keys(snapshot.booking), Object.keys(rounds));
  for (const [name, inventory] of Object.entries(rounds)) {
    assert.equal(JSON.stringify(availableTools(inventory)), JSON.stringify(snapshot.booking[name]), name);
  }
  assert.equal(JSON.stringify(conversationTools), JSON.stringify(snapshot.conversation));

  // 用户要求与库存的全部组合只核对散列。不一致时先看上面的明细。
  const hash = createHash('sha256');
  let count = 0;
  const flags = [false, true];
  const inventories = [undefined, ...(['available', 'insufficient', 'notOnSale', 'overBudget'] as const)
    .flatMap(status => [undefined, null, 38000, 44000].map(price => found(status, price)))];
  for (const mode of ['open', 'query', 'conditional', 'unclear'] as const) {
    for (const book of flags) for (const watch of flags) for (const release of flags) for (const latest of flags) {
      for (const card of [undefined, {}, { max: 40000 }, 'unclear'] as Workflow['card'][]) for (const inventory of inventories) {
        hash.update(JSON.stringify(availableTools(inventory, { mode, book, watch, release, latest, card })) + '\n');
        count++;
      }
    }
  }
  assert.deepEqual({ count, sha256: hash.digest('hex') }, snapshot.states);
});

/** 拦下配置读取和网络，取得模块实际发给模型的请求原文。 */
function capture(t: TestContext, tool: string) {
  const bodies: string[] = [];
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file: any, ...rest: any[]) => {
    if (String(file).endsWith('agent.local.json')) return JSON.stringify({ baseUrl: 'http://localhost/model', model: 'mock' });
    if (String(file).endsWith('mcp.local.json')) return JSON.stringify({ url: 'http://localhost/mcp', allowedTools: [{ name: 'get_weather', description: '查询城市天气' }] });
    return (read as any)(file, ...rest);
  });
  t.mock.method(globalThis, 'fetch', async (url: unknown, { body }: RequestInit) => {
    if (String(url).includes('/model')) {
      bodies.push(String(body));
      return Response.json({ choices: [{ message: { tool_calls: [{ id: 'a', type: 'function', function: { name: tool, arguments: '{}' } }] } }] });
    }
    const message = body ? JSON.parse(String(body)) : {};
    const result = message.method === 'initialize' ? { protocolVersion: '2025-11-25', capabilities: { tools: {} } }
      : message.method === 'tools/list' ? { tools: [{
        name: 'get_weather', description: '远端说明', annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', required: ['city'], properties: {
          city: { type: 'string', description: '远端说明' }, days: { type: 'integer', minimum: 1, maximum: 7 }, unit: { type: 'string', enum: ['C', 'F'] },
        } },
      }] } : undefined;
    return result ? Response.json({ jsonrpc: '2.0', id: message.id, result }) : new Response(null, { status: 202 });
  });
  return bodies;
}

for (const [name, create, tool] of [['knowledge', createKnowledgeModule, 'ask'], ['mcp', createMcpModule, 'askUser']] as const) {
  test(`${name} 模块发给模型的工具 JSON 与迁移前逐字节一致`, async t => {
    const bodies = capture(t, tool);
    await create().reply([{ role: 'user', content: '查一下' }]);
    assert.equal(bodies.length, 1);
    assert.ok(bodies[0].includes(`"tools":${JSON.stringify(snapshot[name])},"tool_choice":"required"`));
  });
}

const parameters = (properties: ToolParameters['properties'], required: string[] = []): ToolParameters =>
  ({ type: 'object', properties, required, additionalProperties: false });
type Outcome = { reply: string } | { feedback: { step: string } };

/** 两步工具：先 look 再 draft。log 记录实际执行过的处理函数。 */
function fixture() {
  const log: string[] = [];
  const specs: ToolSpec<{ looked: boolean }, Outcome>[] = [
    { name: 'look', level: 'read', description: '查看', parameters: parameters({ word: { type: 'string', maxLength: 3 } }, ['word']),
      run: (_call, context) => { log.push('look'); context.looked = true; return { feedback: { step: 'looked' } }; } },
    { name: 'draft', level: 'confirm', description: ({ looked }) => looked ? '准备草稿，沿用条件' : '准备草稿',
      parameters: ({ looked }) => parameters(looked ? {} : { word: { type: 'string' } }),
      run: () => { log.push('draft'); return { reply: '待确认' }; }, invalid: () => ({ reply: '请补充' }) },
  ];
  const registry = new ToolRegistry('demo', specs, '拒绝');
  const context = { looked: false };
  return { log, specs, registry, session: registry.session(context, () => context.looked ? ['draft'] : ['look']) };
}
const rejected = (reason: ToolRejectedError['reason']) => (error: unknown) =>
  error instanceof ToolRejectedError && error.reason === reason && error.message === '拒绝';

test('未注册、本轮未开放、跨轮重放和重复执行一律拒绝，处理函数不执行', async () => {
  const { log, session } = fixture();
  const look = { name: 'look', args: { word: 'a' } };
  await assert.rejects(session.execute(look, signal), rejected('closed'), '还没有开始任何一轮');
  session.tools();
  await assert.rejects(session.execute({ name: 'pay', args: {} }, signal), rejected('unknown'));
  await assert.rejects(session.execute(look, signal), rejected('closed'), '一次失败的调用也用掉本轮');
  for (const name of ['constructor', '__proto__', 'toString']) {
    session.tools();
    await assert.rejects(session.execute({ name, args: {} }, signal), rejected('unknown'));
  }
  session.tools();
  await assert.rejects(session.execute({ name: 'draft', args: {} }, signal), rejected('closed'));
  assert.deepEqual(log, []);

  session.tools();
  assert.deepEqual(await session.execute(look, signal), { feedback: { step: 'looked' } });
  await assert.rejects(session.execute(look, signal), rejected('closed'), '同一轮不能执行两次');
  assert.deepEqual(session.tools().map(tool => tool.function.name), ['draft']);
  await assert.rejects(session.execute(look, signal), rejected('closed'), '上一轮的工具不能带到下一轮');
  assert.deepEqual(log, ['look']);
});

test('多余参数始终拒绝，缺少或不合规时只能追问或拒绝，不执行处理函数', async () => {
  const { log, session } = fixture();
  for (const args of [{}, { word: 1 }, { word: null }, { word: 'long' }, { word: 'a', confirm: true }, { word: 'a', constructor: 1 },
    JSON.parse('{"word":"a","__proto__":{"level":"write"}}')]) {
    session.tools();
    await assert.rejects(session.execute({ name: 'look', args }, signal), rejected('arguments'), JSON.stringify(args));
  }
  const open = fixture();
  const session2 = open.registry.session({ looked: false });
  const run = (args: Record<string, unknown>) => { session2.tools(); return session2.execute({ name: 'draft', args }, signal); };
  assert.deepEqual(await run({ word: 1 }), { reply: '请补充' });
  // 有追问函数也不能把夹带的授权字段当成普通的填写错误。
  for (const field of ['confirm', 'cardPay', 'maxCardPayment']) await assert.rejects(run({ word: 1, [field]: 1 }), rejected('arguments'));
  assert.deepEqual([...log, ...open.log], []);
  assert.deepEqual(await run({ word: '合规' }), { reply: '待确认' });
});

test('按本轮实际发出的定义校验，条件固定后不再接受上一轮的字段', async () => {
  const { session } = fixture();
  session.tools();
  await session.execute({ name: 'look', args: { word: 'a' } }, signal);
  const [{ function: tool }] = session.tools();
  assert.deepEqual([tool.description, tool.parameters.properties], ['准备草稿，沿用条件', {}]);
  await assert.rejects(session.execute({ name: 'draft', args: { word: 'a' } }, signal), rejected('arguments'));
});

test('改动返回的定义或原声明不影响校验，也不影响其他会话', async () => {
  const count = { type: 'integer', maximum: 4 };
  const shared = parameters({ count }, ['count']);
  const spec = { level: 'read' as const, description: '计数', run: ({ args }: { args: any }) => args.count };
  const registry = new ToolRegistry<void, unknown>('demo', [
    { ...spec, name: 'fixed', parameters: shared }, { ...spec, name: 'dynamic', parameters: () => shared },
  ]);
  const session = registry.session();
  for (const name of ['fixed', 'dynamic']) {
    const definition = session.tools().find(tool => tool.function.name === name)!.function.parameters;
    (definition.properties.count as { maximum: number }).maximum = 10;
    definition.required.length = 0;
    (definition.properties as any).confirm = { type: 'boolean' };
    for (const args of [{ count: 8 }, {}, { count: 1, confirm: true }]) {
      await assert.rejects(session.execute({ name, args }, signal), (error: any) => error instanceof ToolRejectedError, name + JSON.stringify(args));
      session.tools();
    }
    const other = registry.session();
    assert.deepEqual(other.tools().find(tool => tool.function.name === name)!.function.parameters, parameters({ count: { type: 'integer', maximum: 4 } }, ['count']));
    await assert.rejects(other.execute({ name, args: { count: 8 } }, signal), ToolRejectedError);
  }
  // 声明方事后改动自己手里的对象，同样不影响本轮已经发出的定义。
  const round = registry.session();
  round.tools();
  count.maximum = 10;
  await assert.rejects(round.execute({ name: 'dynamic', args: { count: 8 } }, signal), ToolRejectedError);
  round.tools();
  await assert.rejects(round.execute({ name: 'fixed', args: { count: 8 } }, signal), ToolRejectedError);
});

test('新一轮没有成功开始时，上一轮的工具也不能再执行', async () => {
  const { specs } = fixture();
  let open = () => ['look'];
  const session = new ToolRegistry('demo', specs, '拒绝').session({ looked: false }, () => open());
  for (const broken of [() => ['absent'], () => { throw new Error('读取失败'); }]) {
    open = () => ['look'];
    session.tools();
    open = broken;
    assert.throws(() => session.tools());
    await assert.rejects(session.execute({ name: 'look', args: { word: 'a' } }, signal), rejected('closed'));
  }
});

test('重名、写操作级别和不支持的参数约束在声明时报错，注册后不能改动', () => {
  const { specs, registry } = fixture();
  const [look] = specs;
  assert.throws(() => new ToolRegistry('demo', [look, { ...look, level: 'confirm' }]), /demo 重复注册了工具 look/);
  // @ts-expect-error 写操作级别在类型上就不能注册。
  const write: ToolSpec<{ looked: boolean }, Outcome> = { ...look, name: 'pay', level: 'write' };
  assert.throws(() => new ToolRegistry('demo', [write]), /写操作不能注册/);
  for (const level of [undefined, 'Read', 'admin']) assert.throws(() => new ToolRegistry('demo', [{ ...look, level } as any]), /写操作不能注册/);
  for (const rule of [{ type: 'string', pattern: '^a' }, { type: 'object' }, { type: ['string', 'null'] }, {}, null, { type: 'array', items: { type: 'string', format: 'date' } }]) {
    const bad = new ToolRegistry('demo', [{ ...look, parameters: parameters({ word: rule }) }]);
    assert.throws(() => bad.session({ looked: false }).tools(), /不支持的类型或约束/, JSON.stringify(rule));
  }
  specs[0].name = 'renamed';
  assert.deepEqual(registry.names(), ['look', 'draft']);
  assert.deepEqual(registry.names('read'), ['look']);
});

test('不同模块的注册中心互相隔离，不能开放或执行对方的工具', async () => {
  const { registry } = fixture();
  assert.throws(() => registry.session({ looked: false }, () => ['searchNotes']).tools(), /demo 没有注册工具 searchNotes/);
  const session = registry.session({ looked: false });
  for (const name of ['prepareBooking', 'searchNotes', 'askUser']) {
    session.tools();
    await assert.rejects(session.execute({ name, args: {} }, signal), rejected('unknown'));
  }
  assert.ok(!bookingTools.names().some(name => ['searchNotes', 'askUser', 'getCapabilities'].includes(name)));
});

test('参数校验支持数组并与 MCP 参数检查口径一致', async () => {
  const check = async (schema: ToolParameters, args: any) => {
    const session = new ToolRegistry<void, boolean>('demo', [{ name: 'a', level: 'read', description: 'a', parameters: schema, run: () => true, invalid: () => false }]).session();
    session.tools();
    return session.execute({ name: 'a', args }, signal).catch(() => false);
  };
  const list = parameters({ pair: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 2, maxItems: 2 } }, ['pair']);
  assert.equal(await check(list, { pair: ['a', 'b'] }), true);
  for (const pair of [['a'], ['a', 'b', 'c'], ['a', ''], ['a', 1], 'ab', { 0: 'a', 1: 'b', length: 2 }, null]) assert.equal(await check(list, { pair }), false, JSON.stringify(pair));

  const schema = safeParameters({ type: 'object', required: ['s'], properties: {
    s: { type: 'string', minLength: 1, maxLength: 2 }, i: { type: 'integer', minimum: 1, maximum: 3 },
    n: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 }, b: { type: 'boolean' }, e: { type: 'integer', enum: [1, 2] },
  } })!;
  for (const args of [{ s: 'ab' }, { s: '😀😀' }, { s: 'a', i: 1, n: 0.5, b: false, e: 2 }]) {
    assert.equal(await check(schema, args), true, JSON.stringify(args));
  }
  for (const args of [{}, { s: '' }, { s: 'abc' }, { s: 1 }, { s: null },
    { s: 'a', i: 0 }, { s: 'a', i: 4 }, { s: 'a', i: 1.5 }, { s: 'a', i: '1' }, { s: 'a', n: 0 }, { s: 'a', n: 1 }, { s: 'a', n: Infinity },
    { s: 'a', b: 'true' }, { s: 'a', e: 3 }, { s: 'a', x: 1 }, { s: 'a', toString: 1 }]) {
    assert.equal(await check(schema, args), false, JSON.stringify(args));
  }
});

test('订场工具只有 read 和 confirm 两级，生成草稿的工具不在只读清单里', () => {
  const drafts: ToolName[] = ['prepareBooking', 'prepareWatchTask', 'prepareReleaseTask', 'prepareCancelTask', 'prepareRefund'];
  assert.deepEqual(bookingTools.names('confirm'), drafts);
  assert.deepEqual([...bookingTools.names('read'), ...drafts].sort(), bookingTools.names().sort());
});

test('订场工具对模型夹带的授权字段在执行前拒绝，参数填错时仍给出对应追问', async () => {
  const executed: string[] = [];
  const turn: BookingTurn = {
    flow: { mode: 'open', book: false, watch: false, release: false, latest: false },
    propose: async (name): Promise<ToolOutcome> => { executed.push(name); return { reply: { action: 'text', text: '' } }; },
    clarify: () => ({ reply: { action: 'ask', text: '追问' } }),
  };
  const session = bookingTools.session(turn);
  const plan = { date: '2026-12-26', window: ['14:00', '16:00'], courts: ['B7'], courtsNeeded: 1 };
  const run = (name: string, args: Record<string, unknown>) => { session.tools(); return session.execute({ name, args }, signal); };
  for (const name of bookingTools.names()) for (const field of ['confirm', 'cardPay', 'maxCardPayment', 'allowFullPrice', 'mobile', 'orderId', 'replaceId', 'level']) {
    await assert.rejects(run(name, { ...plan, [field]: true }), (error: any) => error instanceof ToolRejectedError && /未能识别订场需求/.test(error.message), name + field);
  }
  assert.deepEqual(executed, []);
  assert.deepEqual(await run('prepareBooking', { ...plan, courtsNeeded: 5 }), { reply: { action: 'ask', text: '追问' } });
  assert.deepEqual(await run('listTasks', { date: 42 }), { reply: { action: 'ask', text: '想订哪一天的场？' } });
  await assert.rejects(run('ask', { field: '__proto__' }), ToolRejectedError);
  assert.deepEqual(executed, []);
});

test('经过完整模型循环时，伪造授权和跨轮调用不产生草稿，也不再读取库存', async () => {
  let matrix = 0;
  const plan = { date: '2026-12-26', window: ['14:00', '16:00'], courts: ['B7'], courtsNeeded: 1 };
  const reply = (...calls: [string, unknown][]) => agentReply(settings, { stadiumId: 1, maxPrice: 50000, release: { daysBefore: 2, time: '07:00:00', tzOffset: '+08:00' } },
    [{ role: 'user', content: '周六下午两点到四点订 B7' }], {
      now: Date.parse('2026-12-22T10:30:00+08:00'),
      reads: {
        matrix: async () => { matrix++; return [{ name: 'B7', rowList: [14, 15].map(h => ({ startTime: `${h}:00`, endTime: `${h + 1}:00`, price: 10000, inventory: 0, inSell: 'AVALIABLE_FOR_SALE', curUserOrder: null })) }] as any; },
        quote: async () => null,
      },
      send: async () => {
        const [name, args] = calls.shift()!;
        return Response.json({ choices: [{ message: { tool_calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
      },
    });
  for (const args of [{ ...plan, confirm: true }, { ...plan, cardPay: true, maxCardPayment: 440 }]) await assert.rejects(reply(['prepareBooking', args]), /未能识别/);
  assert.equal(matrix, 0);
  for (const next of [['prepareBooking', {}], ['queryAvailableCourts', plan], ['listOrders', {}], ['prepareWatchTask', { confirm: true }]] as [string, unknown][]) {
    matrix = 0;
    await assert.rejects(reply(['queryAvailableCourts', plan], next), /未能识别/, next[0]);
    assert.equal(matrix, 1);
  }
  const draft: AgentReply = await reply(['queryAvailableCourts', plan], ['prepareWatchTask', {}]);
  assert.equal(draft.action, 'watch');
});

test('注册中心可以直接接入通用循环', async () => {
  const { session, log } = fixture();
  const calls = [['look', '{"word":"a"}'], ['draft', '{}']];
  const sent: any[] = [];
  const reply = await runAgent<string>(settings, [{ role: 'user', content: '开始' }], { instructions: '测试', ...session }, {
    send: async (_url, options) => {
      sent.push(JSON.parse(String(options?.body)));
      const [name, args] = calls.shift()!;
      return Response.json({ choices: [{ message: { tool_calls: [{ id: name, type: 'function', function: { name, arguments: args } }] } }] });
    },
  });
  assert.equal(reply, '待确认');
  assert.deepEqual(log, ['look', 'draft']);
  assert.deepEqual(sent.map(body => body.tools.map((tool: any) => tool.function.name)), [['look'], ['draft']]);
  assert.equal(sent[1].messages.at(-1).content, '{"step":"looked"}');
});
