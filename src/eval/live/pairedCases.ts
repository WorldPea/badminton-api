import { buildCases, DEFAULT_NOW, type Expect, type LiveCase, type LiveTurn } from './cases.ts';

export type PairedTurn = LiveTurn & { expect: Expect & { askField?: AskField; zeroCalls?: true } };
export type PairedCase = Omit<LiveCase, 'turns'> & {
  group: string;
  split: 'tune' | 'holdout';
  critical: boolean;
  now?: number;
  turns: PairedTurn[];
};

// 对照用户收到的追问。既可能来自模型选择的 ask，也可能来自本地检查。
const questions = {
  price: /这个金额指整单原价上限/,
  date: /哪一天|日期请确认/,
  window: /从几点打到几点|时段已开始|时段请确认/,
  courts: /可以选哪些场地|场地请确认/,
  courtsNeeded: /同时订几块|块数请确认/,
  cardPrice: /卡价条件按整单比较/,
  action: /先试算、立即订场、定时开抢/,
  unsupported: /每次处理一个时段/,
  futurePrice: /不能持续按卡价筛选.*本次卡价.*原价上限/,
};
export type AskField = keyof typeof questions;
export function askedField(text: string) {
  return (Object.keys(questions) as AskField[]).find(field => questions[field].test(text)) ?? 'other';
}

const missing: Record<string, AskField> = {
  'ask-date': 'date', 'ask-window': 'window', 'ask-courts': 'courts', 'ask-count': 'courtsNeeded',
  'ask-past': 'window', 'ask-action': 'action', 'ask-multi-slot': 'unsupported', 'card-per-court-unclear': 'cardPrice',
};

// 旧协议回归完整保留。同一句卡价门槛的四种库存与留出样本太相近，不参与配对调优。
const excluded = new Set(['card-within', 'card-over', 'card-none', 'card-exact']);

function groupOf(c: LiveCase) {
  if (c.id === 'chat-explain') return 'precheck';
  if (c.id === 'session-watch-interval-local') return '捡漏';
  if (c.id.startsWith('watch-conditional-')) return '条件分支';
  return c.session ? '直接订场' : c.category;
}

function tuneCases(): PairedCase[] {
  const cases: PairedCase[] = buildCases(DEFAULT_NOW).filter(c => !excluded.has(c.id)).map(c => {
    // 第一条只留日期一个缺项。排除场地一例写清要求订场，避免把其他合理动作判错。
    if (c.id === 'ask-date') c.turns[0].user = '下午两点到四点，帮我订 B7、B6 两块场';
    if (c.id === 'exclude-multiple') c.turns[0].user += '，帮我订场';
    if (c.id === 'session-count-local') c.title = '只改块数，保留其他条件';
    if (c.id === 'session-exclude-local') c.title = '去掉一块候选场，保留其他场地顺序和所需块数';
    const group = groupOf(c);
    return {
      ...c, group, split: 'tune', critical: c.category !== '普通问答' || group === 'precheck',
      turns: c.turns.map((turn, i) => ({
        ...turn, expect: {
          ...turn.expect,
          ...(turn.expect.outcome === 'ask' ? { askField: missing[c.id] } : {}),
          ...(c.id === 'session-watch-interval-local' && i === 1 ? { zeroCalls: true } : {}),
        },
      })),
    };
  });

  for (const [id, duration] of [['cn', '五分钟'], ['number', ' 5 分钟']]) {
    cases.push({
      id: 'precheck-' + id, group: 'precheck', category: '普通问答', title: '解释提前' + duration + '预检',
      split: 'tune', critical: true,
      turns: [{ user: '为什么要提前' + duration + '预检？', expect: { outcome: 'text', tools: [[]] } }],
    });
  }
  const params = { date: '2026-12-26', window: ['14:00', '16:00'], courts: ['B7', 'B6', 'B4'], courtsNeeded: 2, maxPrice: 500 };
  cases.push({
    id: 'session-supplement', group: 'precheck', category: '多轮补充', title: '插问后补时段，按原条件预约',
    split: 'tune', critical: true, session: true, turns: [
      { user: '周六按 B7、B6、B4 要两块，整单原价上限 500 元，帮我订场',
        expect: { outcome: 'ask', askField: 'window', tools: [['ask']] } },
      { user: '为什么要提前五分钟预检？', expect: { outcome: 'text', tools: [[]] } },
      { user: '下午两点到四点', world: { free: ['B4', 'B7', 'A1'] },
        expect: { outcome: 'book', params, tools: [['prepareBooking']],
          inventory: { status: 'available', selected: ['B7', 'B4'], totalPrice: 50000 } } },
    ],
  }, {
    id: 'session-recheck', group: '条件分支', category: '条件分支', title: '改期后重查，捡漏草稿不覆盖原分支',
    split: 'tune', critical: true, session: true, turns: [
      { user: '周六下午两点到四点，按 B7、B6、B4 要两块，整单原价上限 500 元，够就订，不够就捡漏',
        world: { free: ['B4'] }, expect: { outcome: 'watch', tools: [['queryAvailableCourts', 'prepareWatchTask']],
          params: { ...params, mode: 'watch', until: '2026-12-25T15:00', intervalMs: 10000 },
          inventory: { status: 'insufficient', available: ['B4'], selected: [] } } },
      { user: '改到周日', world: { free: ['B4', 'B6'] },
        expect: { outcome: 'book', params: { ...params, date: '2026-12-27' }, tools: [['queryAvailableCourts', 'prepareBooking']],
          inventory: { status: 'available', selected: ['B6', 'B4'], totalPrice: 50000 } } },
    ],
  }, {
    id: 'future-price', group: '卡价条件', category: '卡价条件', title: '任务不能持续筛选卡价，先解释并追问',
    split: 'tune', critical: true, turns: [{
      user: '周六下午两点到四点 B7、B6 两块，帮我挂捡漏，每次都必须满足整单卡价不超过 430 元',
      expect: { outcome: 'ask', askField: 'futurePrice', tools: [['ask']] },
    }],
  });
  return cases;
}

// docs/testing.md 的独立验收样本。每条都以新会话开始，脚本评测和默认付费计划均不包含这些组。
function holdoutCases(): PairedCase[] {
  const fixed = { split: 'holdout' as const, critical: true, now: Date.parse('2026-12-30T09:00:00+08:00') };
  const preview = (courts: string[]): PairedTurn['expect'] => ({
    outcome: 'preview', tools: [['previewBooking'], []],
    params: { date: '2027-01-01', window: ['16:00', '18:00'], courts, courtsNeeded: 2, maxPrice: undefined },
    inventory: { status: 'available', selected: courts.slice(0, 2), totalPrice: 40000 },
  });
  const world = { free: ['B4', 'B6', 'B7'], price: 10000 };
  const result: PairedCase[] = [{
    ...fixed, id: 'read-only-exclude', group: 'read-only-edit', category: '只查改场', title: '移除候选场后仍只查余场',
    session: true, turns: [
      { user: '后天 16 到 18 点，按 B4、B6、B7 要两块，只看余场', world, expect: preview(['B4', 'B6', 'B7']) },
      { user: '去掉 B6', world, expect: preview(['B4', 'B7']) },
    ],
  }];
  for (const one of [true, false]) {
    const free = one ? ['B3'] : [];
    result.push({
      ...fixed, id: one ? 'gap-one' : 'gap-two', group: 'exact-gap', category: '精确缺口',
      title: one ? '恰好缺一块时保留两块要求' : '缺两块时只试算',
      turns: [{
        user: '1 月 2 日 10 到 12 点，B5、B3、B2 按顺序来两块，凑齐就订，正好缺一块才盯着',
        world: { free, price: 10000 },
        expect: { outcome: one ? 'watch' : 'preview', tools: [['queryAvailableCourts', one ? 'prepareWatchTask' : 'previewBooking']],
          params: { date: '2027-01-02', window: ['10:00', '12:00'], courts: ['B5', 'B3', 'B2'], courtsNeeded: 2, maxPrice: undefined,
            ...(one ? { mode: 'watch', until: '2027-01-01T11:00', intervalMs: 10000 } : {}) },
          inventory: { status: 'insufficient', available: free, selected: [] } },
      }],
    });
  }
  for (const strict of [true, false]) {
    const operator = strict ? '低于' : '不超过';
    result.push({
      ...fixed, id: strict ? 'price-strict' : 'price-inclusive', group: 'price-equality', category: '卡价边界',
      title: '报价等于上限，要求' + operator + '上限',
      turns: [{
        user: '1 月 2 日 14 到 16 点，B4、B5 两块，整单卡价' + operator + ' 360 元才订',
        world: { free: ['B4', 'B5'], price: 10000, quote: 36000 },
        expect: { outcome: strict ? 'preview' : 'book', tools: [['queryCardPrice', strict ? 'previewBooking' : 'prepareBooking']],
          params: { date: '2027-01-02', window: ['14:00', '16:00'], courts: ['B4', 'B5'], courtsNeeded: 2, maxPrice: undefined },
          inventory: { status: 'available', selected: ['B4', 'B5'], totalPrice: 40000, cardPrice: 36000 } },
      }],
    });
  }
  return result;
}

export function buildPairedCases(): PairedCase[] {
  return [...tuneCases(), ...holdoutCases()];
}
