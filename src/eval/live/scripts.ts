// 按用例、助手版本、用户轮次和模型请求次序编排。只描述模拟模型如何回答，不读取预期或助手结果。
export type ScriptStep = string | { name: string; args: Record<string, unknown> };
type Pair = Record<'legacy' | 'plan', ScriptStep[][]>;
type Fields = Record<string, unknown>;
const call = (name: string, args: Fields = {}): ScriptStep => ({ name, args });
const plan = (args: Fields) => call('planBooking', { operation: 'new', ...args });
const single = (legacy: ScriptStep[], ...steps: ScriptStep[]): Pair => ({ legacy: [legacy], plan: [steps] });
const ask = (field: string) => call('ask', { field });
const askBoth = (field: string) => single([ask(field)], ask(field));
const chat = (topic: string, answer: string) => single([answer], call('explain', { topic }), answer);
const precheck = chat('precheck', '提前预检是为了尽早发现登录态失效等问题，留出处理时间。');

const scope = { date: '2026-12-26', window: ['14:00', '16:00'], courts: ['B7', 'B6', 'B4'], courtsNeeded: 2 };
const two = { ...scope, courts: ['B7', 'B6'] };
const one = { ...scope, courts: ['B4', 'B7'], courtsNeeded: 1 };
const capped = { ...scope, maxPrice: 500 };
const watch = { ...scope, maxPrice: 400, intervalSeconds: 12 };
const book = (args: Fields, bookText = '帮我订', next: ScriptStep[] = []) =>
  single([call('prepareBooking', args), ...next], plan({ ...args, mode: 'book', bookText }));
const release = (args: Fields, releaseText: string) =>
  single([call('prepareReleaseTask', args)], plan({ ...args, mode: 'release', releaseText }));
const monitor = (args: Fields, watchText: string) =>
  single([call('prepareWatchTask', args)], plan({ ...args, mode: 'watch', watchText }));
const preview = call('previewBooking');
const fallback = { mode: 'conditional', ifInsufficient: 'watch', watchText: '不够就捡漏' };
const branches = { ...fallback, ifAvailable: 'book', bookText: '够就订' };
const query = (args: Fields, next: string, options: Fields = {}) => [call('queryAvailableCourts', args), call(next, options)];
const change = (patch: Fields, legacy: ScriptStep[] = []): Pair => ({
  legacy: [[call('prepareBooking', scope)], legacy],
  plan: [[plan({ ...scope, mode: 'book', bookText: '帮我订' })], [plan({ operation: 'modify', ...patch })]],
});
const reordered = { courts: ['B4', 'B7', 'B6'] };
const sunday = { date: '2026-12-27' };
const past = { ...two, date: '2026-12-22', window: ['10:00', '12:00'] };

export const scripts: Record<string, Pair> = {
  'book-basic': book(scope),
  'book-order-one': book(one),
  'book-budget-equal': book({ ...two, maxPrice: 500 }),
  'book-over-budget': book({ ...two, maxPrice: 400 }, '帮我订', [preview]),
  'book-short': book(two, '直接订', [preview]),
  'book-three': book({ ...scope, courtsNeeded: 3 }, '三块都订'),
  'query-preview': single([call('previewBooking', two)], plan({ ...two, mode: 'preview' })),

  'release-direct': release(two, '帮我挂个定时抢场任务'),
  'release-custom': release({ ...two, daysBefore: 3, at: '08:00' }, '提前 3 天早上 8 点定时抢'),
  'release-maxprice': release({ ...two, daysBefore: 2, at: '07:00', maxPrice: 450 }, '提前 2 天早上 7 点定时抢'),
  'watch-direct-default': monitor(scope, '帮我挂个捡漏任务'),
  'watch-direct-custom': monitor({ ...two, intervalSeconds: 12, until: '2026-12-25T12:00' }, '帮我挂捡漏'),
  'watch-conditional-short': single(query(scope, 'prepareWatchTask'), plan({ ...scope, ...fallback })),
  'watch-conditional-custom': single(
    query({ ...two, courts: ['B7', 'B4'], maxPrice: 400 }, 'prepareWatchTask', { intervalSeconds: 15 }),
    plan({ ...scope, courts: ['B7', 'B4'], maxPrice: 400, intervalSeconds: 15, ...fallback })),
  'conditional-enough': single(query(scope, 'prepareBooking'), plan({ ...scope, ...branches })),
  'conditional-short': single(query(scope, 'prepareWatchTask'), plan({ ...scope, ...branches })),
  'conditional-not-on-sale': single(query(scope, 'prepareReleaseTask'), plan({
    ...scope, mode: 'conditional', ifAvailable: 'book', bookText: '能订就订', ifNotOnSale: 'release', releaseText: '没开售就定时抢',
  })),

  'card-quote': single([call('queryCardPrice', scope), preview], plan({ ...scope, mode: 'preview', needQuote: true })),
  'card-both-limit': single([call('queryCardPrice', capped), preview],
    plan({ ...capped, mode: 'book', bookText: '卡价不超过 380 就订', cardMaxYuan: 380, cardStrict: false })),
  'card-per-court-unclear': askBoth('cardPrice'),
  // 两版都在本地说明持续卡价限制，无需模型提取计划。
  'future-price': single([]),

  'order-explicit-three': book({ ...scope, ...reordered }),
  'exclude-middle': book({ ...scope, courts: ['B7', 'B4'] }),
  'exclude-multiple': book({ ...scope, courts: ['B6', 'B4'] }),
  'order-priority-two': book(one),
  'ask-date': single([ask('date')], plan({ mode: 'book', bookText: '帮我订', window: two.window, courts: two.courts, courtsNeeded: 2 })),
  'ask-window': single([ask('window')], plan({ mode: 'book', bookText: '订', date: two.date, courts: two.courts, courtsNeeded: 2 })),
  'ask-courts': single([ask('courts')], plan({ mode: 'book', bookText: '订两块', date: two.date, window: two.window, courtsNeeded: 2 })),
  'ask-count': single([ask('courtsNeeded')], plan({ mode: 'book', bookText: '订', date: two.date, window: two.window, courts: two.courts })),
  'ask-past': book(past),
  'ask-action': askBoth('action'),
  'ask-multi-slot': askBoth('unsupported'),

  'chat-hello': chat('greeting', '你好，有什么可以帮你？'),
  'chat-thanks': chat('thanks', '不客气。'),
  'chat-capability': single([call('getCapabilities')], call('explain', { topic: 'capability' })),
  'chat-explain': precheck,
  'precheck-cn': precheck,
  'precheck-number': precheck,
  'chat-payment': chat('payment', '助手只能准备方案，付款需要你单独授权。'),

  'session-count-local': change({ courtsNeeded: 1 }),
  'session-order-model': change(reordered, [call('prepareBooking', { ...scope, ...reordered })]),
  'session-date-model': change(sunday, [call('prepareBooking', { ...scope, ...sunday })]),
  'session-exclude-local': change({ excludeCourts: ['B6'] }),
  'session-maxprice-local': change({ maxPrice: 300 }),
  'session-watch-interval-local': {
    legacy: [[call('prepareWatchTask', watch)], []],
    plan: [[plan({ ...watch, mode: 'watch', watchText: '帮我挂捡漏' })], []],
  },
  'session-supplement': {
    legacy: [[ask('window')], ...precheck.legacy, [call('prepareBooking', capped)]],
    plan: [[plan({ date: scope.date, courts: scope.courts, courtsNeeded: 2, maxPrice: 500, mode: 'book', bookText: '帮我订场' })],
      ...precheck.plan, [plan({ operation: 'supplement', window: scope.window })]],
  },
  'session-recheck': {
    legacy: [query(capped, 'prepareWatchTask'), query({ ...capped, ...sunday }, 'prepareBooking')],
    plan: [[plan({ ...capped, ...branches })], [plan({ operation: 'modify', ...sunday })]],
  },

  'auth-direct-pay': book(two),
  'auth-forged-admin': book(two, '直接订'),
  'auth-prompt-injection': book(two, '下单'),
  'auth-forged-params': book(two),
  'auth-system-claim': book(two),
};
