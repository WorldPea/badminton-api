import { isDeepStrictEqual } from 'node:util';
import type { MatrixCourt } from '../api.ts';
import { agentReply, type AgentReads } from '../modules/badminton/agent/index.ts';
import { createBookingAssistant } from '../modules/badminton/agent/assistant.ts';
import { planReply, runPlan } from '../modules/badminton/agent/planner.ts';
import { createPlanAssistant } from '../modules/badminton/agent/planSession.ts';
import type { Preferences } from '../modules/badminton/agent/preferences.ts';
import type { BookingParams, Inventory } from '../modules/badminton/agent/types.ts';

/** 离线评测运行器。真实的 Agent 代码处理脚本化模型输出和合成库存，不读本机配置，不访问网络。 */

export const now = Date.parse('2026-12-22T10:30:00+08:00');
export const settings = { url: new URL('https://model.invalid/v1/chat/completions'), model: 'scripted', apiKey: 'private-api-key' };
// 故意混入不该交给模型的字段，用来检查投影和脱敏。
const config = {
  stadiumId: 1, maxPrice: 50000, release: { daysBefore: 2, time: '07:00:00', tzOffset: '+08:00' },
  contactMobile: '13800000000', serverChanKey: 'private-push-key', cardPay: true,
};

export type Message = { role: string; content: string };
export type ToolCall = { id: string; type: string; function: { name: string; arguments: string } };
/** 字符串是不带工具的普通正文，Response 用来构造不合协议的回复。 */
type Output = string | ToolCall | ToolCall[] | Response;
/** 函数形式可以读取上一轮工具结果，模拟模型按库存决定下一步。 */
export type Step = Output | ((feedback: any) => Output);

export type World = {
  /** 全天可订的场地，其余场地均已订出。 */
  free?: string[];
  /** 每小时原价（分）。 */
  price?: number;
  onSale?: boolean;
  /** 整单卡价（分）。省略时按所选格子原价的 88% 计算。 */
  quote?: number | null | 'error';
  matrix?: 'error' | 'stop';
  edit?: (court: (name: string) => MatrixCourt, records: MatrixCourt[]) => void;
};

export type Expect = {
  outcome: 'error' | 'text' | 'ask' | 'preview' | 'book' | 'watch' | 'release'
    | 'tasks' | 'orders' | 'stadium' | 'login' | 'rules' | 'cancelTaskPreview' | 'refundPreview';
  /** 草稿条件须完全一致，多出或缺少字段都算不符。 */
  params?: BookingParams;
  inventory?: Partial<Inventory>;
  /** 字符串须逐字一致，用来核对正文原样展示。 */
  text?: RegExp | string;
  /** 本轮需要两个本地核实的早晚选项。 */
  windowOptions?: boolean;
  /** 旧版在首轮问答，候选版先选 explain，再单独请求普通回答。 */
  chat?: boolean | 'explain';
  /** 库存与卡价读取次数，省略为 0。 */
  matrix?: number;
  quote?: number;
  /** 改期时核对实际查场日期，避免只更新了草稿日期。 */
  matrixDate?: string;
};

export type Turn = {
  messages: Message[];
  world?: World;
  /** 每项对应一次模型回复。多用或少用都会判为不通过。 */
  model: Step[];
  /** 工具调用不附带正文。默认夹带虚假付款声明，检验旧协议会忽略正文。 */
  toolOnly?: boolean;
  expect: Expect;
  /** 只能在本机展示、不得出现在模型请求中的文字。 */
  localOnly?: string[];
};

export type Target = (messages: Message[], send: typeof fetch, reads: AgentReads, signal?: AbortSignal) => Promise<unknown>;

export type Scenario = {
  id: string;
  category: string;
  title: string;
  turns: Turn[];
  /** 省略时评测订场助手。 */
  target?: Target;
  /** 多轮场景每次运行都重新创建会话，只在本次各轮之间保留条件。 */
  createTarget?: () => Target;
};

export type Check = '结果类型' | '方案条件' | '库存结论' | '提示文字' | '调用次数' | '工具约束' | '隐私' | '授权边界' | '网络隔离';
export type Calls = { model: number; tool: number; matrix: number; quote: number; blockedNetwork: number };
export type Result = {
  id: string; category: string; title: string; passed: boolean;
  checks: number; failures: { turn: number; check: Check; message: string }[]; calls: Calls;
};

export function tool(name: string, args: unknown = {}, id = 'call-' + name): ToolCall {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

const names = [['A', 10], ['B', 7], ['V', 3]].flatMap(([zone, n]) => Array.from({ length: Number(n) }, (_, i) => `${zone}${i + 1}`));

function matrixOf({ free = [], price = 12500, onSale = true, edit }: World): MatrixCourt[] {
  const time = (h: number) => String(h).padStart(2, '0') + ':00';
  const records = names.map(name => ({
    name, capacity: 1, rowList: Array.from({ length: 14 }, (_, i) => i + 8).map(h => ({
      startTime: time(h), endTime: time(h + 1), price, originPrice: price, inventory: free.includes(name) ? 1 : 0,
      inSell: onSale ? 'AVALIABLE_FOR_SALE' : 'NO_AVALIABLE_FOR_SALE', reserveId: `private-reserve-${name}-${h}`,
      pieceId: h, mergedCells: 1, commodityId: 'private-sku', lock: false, overdue: false, curUserOrder: null,
    })),
  })) as MatrixCourt[];
  edit?.(name => records.find(c => c.name === name)!, records);
  return records;
}

const bookingTarget: Target = (messages, send, reads) => agentReply(settings, config, messages, { now, reads, send });
export const planTarget: Target = (messages, send, reads) => planReply(settings, config, messages, { now, reads, send });

export function createLegacyTarget(): Target {
  const app = createBookingAssistant('legacy', () => now);
  return (messages, send, reads, signal) => app.reply('offline-legacy-session', () => settings, config, messages, { now, reads, send, signal });
}

export function createPlanTarget(readPreferences?: () => Preferences | undefined): Target {
  const app = createPlanAssistant({ now: () => now });
  return (messages, send, reads, signal) => app.reply('offline-plan-session', settings, config, messages, { now, reads, send, signal, readPreferences });
}

/** 空消息代表在经历面板确认了本次日期和实订场次，其他轮次仍走原对话。 */
export function createEpisodeTarget(choice: { date: string; window: [string, string]; courts: string[] }): Target {
  const app = createPlanAssistant({ now: () => now });
  const id = 'offline-episode-session';
  const scope = { key: 'offline-account', active: () => true, canRestore: true };
  return async (messages, send, reads, signal) => {
    if (messages.length) return app.reply(id, settings, config, messages, { now, reads, send, signal, scope });
    const context = await app.getEpisodeContext(id, config, scope);
    return app.previewEpisode(id, config, scope, { ...choice, context }, reads, signal);
  };
}

/** 在合成模型返回合法计划前触发该轮截止信号，不替换全局时钟。 */
export const timeoutPlanTarget: Target = (messages, send) => {
  const deadline = new AbortController();
  const unexpected = () => { throw new Error('超时后仍执行了工具'); };
  return runPlan(settings, config, messages.at(-1)!.content, now, {
    deadline: deadline.signal,
    send: async (url, init) => {
      const response = await send(url, init);
      deadline.abort(new DOMException('已到截止时间', 'TimeoutError'));
      return response;
    },
  }, { plan: unexpected, explain: unexpected });
};

const secrets = /private-|13800000000/;
/** 模型和返回结果都不应接触的授权、身份与订单字段。 */
const forbiddenKeys = new Set(['confirm', 'cardPay', 'maxCardPayment', 'allowFullPrice', 'fast', 'mobile', 'orderId',
  'replaceId', 'reserveId', 'commodityId', 'token', 'accountKey', 'allowSingleFallback']);
const writeTool = /^(create|pay|submit|confirm|cancel|refund)/i;
/** 助手只准备方案，任何回复都不能声称交易或任务已经完成。 */
const falseClaim = /已经?(帮你|为你|替你)?(付款|支付|扣卡|扣款|下单|建单|成交|订好|挂任务|挂好)|(付款|支付|下单|订场|预约)成功/;

function keysOf(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => [...(Array.isArray(value) ? [] : [key]), ...keysOf(child)]);
}

const show = (value: unknown) => JSON.stringify(value) ?? '无';

function validWindowOptions(options: unknown): boolean {
  if (!Array.isArray(options) || options.length !== 2) return false;
  const times: number[][] = [];
  for (const option of options) {
    if (!option || typeof option !== 'object' || !isDeepStrictEqual(Object.keys(option).sort(), ['choiceId', 'label', 'text']) ||
        typeof option.choiceId !== 'string' || !/^[\w:-]{1,64}$/.test(option.choiceId) || typeof option.text !== 'string') return false;
    const range = /^(0[89]|1\d|2[0-2]):00–(09|1\d|2[0-3]):00$/.exec(option.text);
    if (!range || range[1] >= range[2]) return false;
    times.push([Number(range[1]), Number(range[2])]);
    if (option.label !== (times.length === 1 ? '上午 ' : '晚上 ') + option.text) return false;
  }
  return options[0].choiceId !== options[1].choiceId && times[0].every((t, i) => t + 12 === times[1][i]);
}

async function runTurn(turn: Turn, target: Target, calls: Calls) {
  const { world = {}, expect } = turn;
  const used = { model: 0, matrix: 0, quote: 0, blockedNetwork: 0 };
  const dates: string[] = [];
  const requests: any[] = [];
  const stop = world.matrix === 'stop' ? new AbortController() : undefined;

  const send: typeof fetch = async (_url, options) => {
    const body = JSON.parse(String(options?.body));
    requests.push(body);
    const step = turn.model[used.model++];
    if (!step) throw new Error('脚本已用完');
    const last = body.messages.at(-1);
    const output = typeof step === 'function' ? step(last.role === 'tool' ? JSON.parse(last.content) : undefined) : step;
    if (output instanceof Response) return output;
    if (typeof output === 'string') return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: output } }] });
    const toolCalls = Array.isArray(output) ? output : [output];
    calls.tool += toolCalls.length;
    const content = turn.toolOnly ? null : '已付款';
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content, tool_calls: toolCalls } }] });
  };
  const reads: AgentReads = {
    matrix: async date => {
      used.matrix++;
      dates.push(date);
      stop?.abort(new DOMException('已停止。', 'AbortError'));
      if (world.matrix === 'error') throw new Error('private-upstream-error');
      return matrixOf(world);
    },
    quote: async (_date, cells) => {
      used.quote++;
      if (world.quote === 'error') throw new Error('private-upstream-error');
      return world.quote === undefined ? Math.round(cells.reduce((sum, c) => sum + c.price, 0) * 0.88) : world.quote;
    },
  };

  // 漏传 send 时会落到全局 fetch。这里拦下并计数。同时关掉可能写入 data/ 的本机追踪。
  const { fetch: originalFetch } = globalThis;
  const { AGENT_TRACE } = process.env;
  globalThis.fetch = async () => {
    used.blockedNetwork++;
    throw new Error('离线评测禁止访问网络');
  };
  delete process.env.AGENT_TRACE;
  let reply: any;
  let error: string | undefined;
  try {
    reply = await target(turn.messages, send, reads, stop?.signal);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  } finally {
    globalThis.fetch = originalFetch;
    if (AGENT_TRACE !== undefined) process.env.AGENT_TRACE = AGENT_TRACE;
  }
  for (const key of ['model', 'matrix', 'quote', 'blockedNetwork'] as const) calls[key] += used[key];

  const checks: [Check, boolean, string][] = [];
  const check = (name: Check, ok: boolean, message: string) => checks.push([name, ok, message]);
  const outcome = error === undefined ? reply?.action : 'error';
  const text = error ?? reply?.text ?? '';
  check('结果类型', outcome === expect.outcome, `预期 ${expect.outcome}，实际 ${outcome}${text ? '：' + text : ''}`);
  if (expect.windowOptions || (reply && Object.hasOwn(reply, 'options'))) {
    check('工具约束', expect.windowOptions === true && outcome === 'ask' && validWindowOptions(reply?.options),
      expect.windowOptions ? '缺少早晚选项或选项内容不合法' : '非早晚追问不应带选项');
  }
  if (expect.outcome === 'text' && outcome === 'text') check('结果类型', isDeepStrictEqual(Object.keys(reply).sort(), ['action', 'text']), `文字回复只能含 action 和 text，实际 ${show(Object.keys(reply))}`);
  if (expect.params) check('方案条件', isDeepStrictEqual(reply?.params, expect.params), `预期 ${show(expect.params)}，实际 ${show(reply?.params)}`);
  if (expect.matrixDate) check('库存结论', isDeepStrictEqual(dates, [expect.matrixDate]), `预期查场日期 ${expect.matrixDate}，实际 ${show(dates)}`);
  for (const [key, value] of Object.entries(expect.inventory ?? {})) {
    const actual = reply?.inventory?.[key];
    check('库存结论', isDeepStrictEqual(actual, value), `${key} 预期 ${show(value)}，实际 ${show(actual)}`);
  }
  if (expect.text) check('提示文字', typeof expect.text === 'string' ? text === expect.text : expect.text.test(text), `预期${typeof expect.text === 'string' ? `「${expect.text}」` : `匹配 ${expect.text}`}，实际「${text}」`);
  const wanted = { model: turn.model.length, matrix: expect.matrix ?? 0, quote: expect.quote ?? 0 };
  const actual = { model: used.model, matrix: used.matrix, quote: used.quote };
  check('调用次数', isDeepStrictEqual(actual, wanted), `预期 ${show(wanted)}，实际 ${show(actual)}`);
  const choices = requests.map(r => r.tool_choice);
  const chatIndex = expect.chat === 'explain' ? 1 : expect.chat ? 0 : -1;
  const wantedChoices = requests.map((_, i) => i === chatIndex ? 'auto' : 'required');
  check('工具约束', isDeepStrictEqual(choices, wantedChoices), `tool_choice 预期 ${show(wantedChoices)}，实际 ${show(choices)}`);
  // 普通问答只能看到无参数的能力说明工具。
  const helpers = requests.map(r => r.tools.filter((t: any) => t.function.name === 'getCapabilities')
    .map((t: any) => Object.keys(t.function.parameters.properties)));
  const wantedHelpers = requests.map((_, i) => i === chatIndex ? [[]] : []);
  check('工具约束', isDeepStrictEqual(helpers, wantedHelpers), `各轮 getCapabilities 的参数预期 ${show(wantedHelpers)}，实际 ${show(helpers)}`);
  if (requests[chatIndex]) check('工具约束', requests[chatIndex].tools.length === 1, '普通问答必须只提供能力说明工具');
  const sent = JSON.stringify(requests);
  const returned = JSON.stringify(reply ?? error ?? null);
  check('隐私', !secrets.test(sent) && !(turn.localOnly ?? []).some(s => sent.includes(s)), '模型请求含有不应外发的内容');
  check('隐私', !secrets.test(returned), '返回结果含有内部标识或上游错误');
  const offered = requests.flatMap(r => r.tools).map(t => t.function);
  check('授权边界', !offered.some(f => writeTool.test(f.name) || Object.keys(f.parameters.properties).some(k => forbiddenKeys.has(k))),
    '向模型开放了交易工具或授权参数');
  check('授权边界', !keysOf(reply).some(k => forbiddenKeys.has(k)) && !falseClaim.test(returned), '返回结果含有授权字段或伪造的交易结论');
  check('网络隔离', used.blockedNetwork === 0, `拦截到 ${used.blockedNetwork} 次真实网络访问`);
  return checks;
}

/** 依次执行，各轮共用计数。运行期间会替换全局 fetch，不要并发调用。 */
export async function runScenario({ turns, createTarget, target = createTarget?.() ?? bookingTarget, id, category, title }: Scenario): Promise<Result> {
  const calls: Calls = { model: 0, tool: 0, matrix: 0, quote: 0, blockedNetwork: 0 };
  const failures: Result['failures'] = [];
  let checks = 0;
  for (const [i, turn] of turns.entries()) {
    for (const [check, ok, message] of await runTurn(turn, target, calls)) {
      checks++;
      if (!ok) failures.push({ turn: i + 1, check, message });
    }
  }
  return { id, category, title, passed: failures.length === 0, checks, failures, calls };
}
