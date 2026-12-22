import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bookingWorkflow, canUseTool } from './modules/badminton/agent/policy.ts';
import { definitions } from './modules/badminton/agent/tools.ts';
import type { Inventory, ToolName, Workflow } from './modules/badminton/agent/types.ts';
import { defineWorkflow, ToolRegistry, type ToolParameters } from './core/index.ts';

type State = { found?: number; paused?: boolean };

/** 一段与订场无关的流程：先搜索，有结果再展开，没有结果就换词，最多到这里结束。 */
const search = defineWorkflow<State, 'search' | 'read' | 'retry', 'find' | 'open' | 'save' | 'ask'>({
  start: 'search',
  allow: (tool, { paused }) => !(paused && tool === 'save'),
  steps: {
    search: { tools: ['ask', 'find'], next: ({ found }) => found === undefined ? undefined : found > 0 ? 'read' : 'retry' },
    read: { tools: ({ found }) => ['ask', 'open', ...(found === 1 ? ['save' as const] : [])] },
    retry: { tools: ['ask', 'find'] },
  },
});

test('按最新状态推进步骤、选择分支，并给出本步允许的工具', () => {
  const cases: [State, string, string[]][] = [
    [{}, 'search', ['ask', 'find']],
    [{ found: 0 }, 'retry', ['ask', 'find']],
    [{ found: 1 }, 'read', ['ask', 'open', 'save']],
    [{ found: 5 }, 'read', ['ask', 'open']],
    [{ found: 1, paused: true }, 'read', ['ask', 'open']],
  ];
  for (const [state, step, tools] of cases) {
    assert.equal(search.step(state), step);
    assert.deepEqual(search.tools(state), tools);
    for (const tool of ['find', 'open', 'save', 'ask'] as const) assert.equal(search.allows(tool, state), tools.includes(tool));
  }
  // 状态变化后重新推进，不残留上一次的位置。
  const state: State = {};
  assert.equal(search.step(state), 'search');
  state.found = 2;
  assert.equal(search.step(state), 'read');
  state.found = undefined;
  assert.equal(search.step(state), 'search');
});

test('连续经过多步时停在最后一步，步骤有环或不存在时报错', () => {
  const chain = defineWorkflow<{ to: number }, 'a' | 'b' | 'c', string>({
    start: 'a', steps: { a: { tools: [], next: s => s.to > 0 ? 'b' : undefined }, b: { tools: [], next: s => s.to > 1 ? 'c' : undefined }, c: { tools: ['end'] } },
  });
  assert.deepEqual([0, 1, 2].map(to => chain.step({ to })), ['a', 'b', 'c']);
  assert.deepEqual(chain.tools({ to: 2 }), ['end']);
  const loop = defineWorkflow<void, 'a' | 'b', string>({ start: 'a', steps: { a: { tools: [], next: () => 'b' }, b: { tools: [], next: () => 'a' } } });
  assert.throws(() => loop.tools(), /循环/);
  for (const name of ['missing', 'constructor']) {
    const broken = defineWorkflow<void, 'a', string>({ start: 'a', steps: { a: { tools: ['x'], next: () => name as 'a' } } });
    assert.throws(() => broken.tools(), new RegExp('没有步骤 ' + name));
  }
});

test('与注册中心配合时，工具推进状态后下一轮按新步骤开放', async () => {
  const state: State = {};
  const parameters: ToolParameters = { type: 'object', properties: {}, required: [], additionalProperties: false };
  const tool = (name: 'find' | 'open' | 'save' | 'ask', run = () => name) => ({ name, level: 'read' as const, description: name, parameters, run });
  const session = new ToolRegistry<State, string, 'find' | 'open' | 'save' | 'ask'>('notes', [
    tool('ask'), tool('find', () => { state.found = 1; return 'find'; }), tool('open'), tool('save'),
  ]).session(state, () => search.tools(state));
  const { signal } = new AbortController();
  const names = () => session.tools().map(item => item.function.name);
  assert.deepEqual(names(), ['ask', 'find']);
  await assert.rejects(session.execute({ name: 'open', args: {} }, signal), '不能跳过搜索');
  names();
  await session.execute({ name: 'find', args: {} }, signal);
  assert.deepEqual(names(), ['ask', 'open', 'save']);
  await assert.rejects(session.execute({ name: 'find', args: {} }, signal), '已经离开搜索步骤');
});

const flow = (patch: Partial<Workflow> = {}): Workflow => ({ mode: 'open', book: false, watch: false, release: false, latest: false, ...patch });
const found = (status: Inventory['status'], cardPrice?: number | null): Inventory => ({ status, cardPrice, available: [], selected: [] });
const all = Object.keys(definitions) as ToolName[];
const views = all.slice(7);

test('订场流程的步骤、分支和每步工具', () => {
  const conditional = flow({ mode: 'conditional', book: true, latest: true });
  const either = flow({ mode: 'conditional', book: true, watch: true, latest: true });
  const reading = ['ask', 'previewBooking'];
  const cases: [string, Workflow, Inventory | undefined, string, string[]][] = [
    ['没有特别要求', flow(), undefined, 'request', all],
    ['说法矛盾时由处理函数追问', flow({ mode: 'unclear' }), undefined, 'request', all],
    ['只查询', flow({ mode: 'query' }), undefined, 'request', [...reading, 'queryCardPrice', 'queryAvailableCourts', ...views]],
    ['刚提出够就订', conditional, undefined, 'inspect', ['ask', 'prepareBooking', 'queryCardPrice', 'queryAvailableCourts']],
    ['只说不够就捡漏', flow({ mode: 'conditional', watch: true, latest: true }), undefined, 'inspect', ['ask', 'queryCardPrice', 'queryAvailableCourts']],
    ['沿用上文的条件', { ...conditional, latest: false }, undefined, 'inspect', ['ask', 'previewBooking', 'prepareBooking', 'queryCardPrice', 'queryAvailableCourts', ...views]],
    ['够', either, found('available'), 'available', [...reading, 'prepareBooking', 'queryCardPrice']],
    ['够但还没核对卡价', { ...either, card: { max: 40000 } }, found('available'), 'available', [...reading, 'queryCardPrice']],
    ['卡价合格', { ...either, card: { max: 40000 } }, found('available', 40000), 'available', [...reading, 'prepareBooking']],
    ['卡价超出', { ...either, card: { max: 40000 } }, found('available', 40001), 'available', reading],
    ['没有合格卡价', flow(), found('available', null), 'available', reading],
    ['不够', either, found('insufficient'), 'insufficient', [...reading, 'prepareWatchTask']],
    ['不够，但用户没说过捡漏', conditional, found('insufficient'), 'insufficient', reading],
    ['不够，但只查询', flow({ mode: 'query' }), found('insufficient'), 'insufficient', reading],
    ['没开售', flow(), found('notOnSale'), 'notOnSale', [...reading, 'prepareReleaseTask']],
    ['没开售，但用户没说过定时', either, found('notOnSale'), 'notOnSale', reading],
    ['超出原价上限', either, found('overBudget'), 'overBudget', reading],
  ];
  for (const [title, workflow, inventory, step, tools] of cases) {
    const state = { flow: workflow, inventory };
    assert.equal(bookingWorkflow.step(state), step, title);
    assert.deepEqual(bookingWorkflow.tools(state).sort(), [...tools].sort(), title);
    for (const name of all) assert.equal(canUseTool(name, inventory, workflow), tools.includes(name), title + name);
  }
});
