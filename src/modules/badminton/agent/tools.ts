import { ToolRegistry, type ToolParameters, type ToolSession, type ToolSpec } from '../../../core/registry.ts';
import type { ModelLevel } from '../../../core/permission.ts';
import { validDate } from './draft.ts';
import { bookingWorkflow, openFlow } from './policy.ts';
import { badReply, questions } from './prompt.ts';
import type {
  AgentReply, BookingAction, BookingTurn, FunctionTool, Inventory, JsonObject, ToolName, ToolOutcome, ViewAction, Workflow,
} from './types.ts';

export { inspectCourts } from './inventory.ts';
export type { AgentReads, Inventory } from './types.ts';

type Definition = Omit<ToolSpec<BookingTurn, ToolOutcome, ToolName>, 'name'>;

const date = { type: 'string', description: '打球日期 YYYY-MM-DD' };
const plan = {
  date,
  window: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 2, description: '起止整点，例如 ["14:00","16:00"]，08:00 到 23:00' },
  courts: { type: 'array', items: { type: 'string' }, minItems: 1, description: '按用户优先顺序列出全部允许场地。场号范围 A1-A10、B1-B7、V1-V3' },
  courtsNeeded: { type: 'integer', minimum: 1, maximum: 4, description: '同时要几块场，每块连续覆盖整个时段' },
  maxPrice: { type: 'number', description: '用户明确指定的整单原价上限，元' },
};
const release = {
  daysBefore: { type: 'integer', minimum: 0, maximum: 14, description: '提前几天开抢' },
  at: { type: 'string', description: '开抢时刻 HH:mm' },
};
const watch = {
  until: { type: 'string', description: '捡漏截止时间 YYYY-MM-DDTHH:mm' },
  intervalSeconds: { type: 'integer', minimum: 3, maximum: 60, description: '轮询间隔秒数' },
};

export const bookingFields = { ...plan, ...release, ...watch };

export const parameters = (properties: JsonObject, required: string[] = []): ToolParameters =>
  ({ type: 'object', properties, required, additionalProperties: false });
const ask = (text: string) => ({ reply: { action: 'ask' as const, text } });

/** 查到库存后沿用首次条件，不再声明选场字段，模型额外传入时拒绝。 */
function booking(action: BookingAction, level: ModelLevel, description: string, properties: JsonObject = {}): Definition {
  return {
    level,
    description: ({ inventory }) => description + (inventory ? '，沿用查询条件' : ''),
    parameters: ({ inventory }) => inventory ? parameters(properties)
      : parameters({ ...plan, ...properties }, ['date', 'window', 'courts', 'courtsNeeded']),
    run: ({ name, args }, turn) => turn.propose(name, action, args),
    invalid: ({ name, args }, turn) => turn.clarify(name, action, args),
  };
}

/** 仅返回视图标识和可选日期。账号、任务和订单由本地页面另行读取。 */
export function viewTools<Context>(open: (context: Context, action: ViewAction, date?: string) => AgentReply) {
  function view(action: ViewAction, level: ModelLevel, description: string, properties: JsonObject = {}, required: string[] = []):
    Omit<ToolSpec<Context, { reply: AgentReply }>, 'name'> {
    return {
      level, description, parameters: parameters(properties, required),
      run: ({ args: { date } }, context) => date === undefined || validDate(date)
        ? { reply: open(context, action, date) } : ask(questions.date),
      invalid: () => ask(questions.date),
    };
  }
  return {
    getStadiumInfo: view('stadium', 'read', '查看当前场馆信息、地址及营业时间'),
    getBookingRules: view('rules', 'read', '查看本系统的预约限制、开售及捡漏规则'),
    checkLoginStatus: view('login', 'read', '检查场馆登录状态'),
    listTasks: view('tasks', 'read', '查看当前任务，可按打球日期筛选', { date }),
    listOrders: view('orders', 'read', '查看当前账号最近的本地订单摘要，可按打球日期筛选', { date }),
    prepareCancelTask: view('cancelTaskPreview', 'confirm', '按打球日期准备取消任务，仍需人工核对', { date }, ['date']),
    prepareRefund: view('refundPreview', 'confirm', '按打球日期预览订单可退金额，仍需人工核对', { date }, ['date']),
  };
}

// 名称、参数、级别和处理函数在同一处维护。声明顺序就是发给模型的顺序。
export const definitions: Record<ToolName, Definition> = {
  ask: {
    level: 'read', description: '缺少条件或请求不支持的操作时追问',
    parameters: parameters({ field: { type: 'string', enum: Object.keys(questions) } }, ['field']),
    run: ({ args }) => ask(questions[args.field as keyof typeof questions]),
  },
  previewBooking: booking('preview', 'read', '仅展示试算或查询结果，不生成建单或任务卡'),
  prepareBooking: booking('book', 'confirm', '生成立即订场确认卡'),
  queryCardPrice: booking('preview', 'read', '查询整单储值卡报价，不能付款'),
  prepareWatchTask: booking('watch', 'confirm', '生成捡漏任务确认卡', watch),
  prepareReleaseTask: booking('release', 'confirm', '生成定时开抢任务确认卡', release),
  queryAvailableCourts: booking('preview', 'read', '条件预约第一步，查询实时库存，再决定下一步'),
  ...viewTools<BookingTurn>((_, action, date) => date === undefined ? { action } : { action, date }),
};

export const bookingTools = new ToolRegistry<BookingTurn, ToolOutcome, ToolName>('badminton',
  (Object.keys(definitions) as ToolName[]).map(name => ({ name, ...definitions[name] })), badReply);

/** 一次订场请求的工具。每轮按最新库存和用户要求决定开放哪些。 */
export function bookingSession(turn: BookingTurn): ToolSession<ToolOutcome, ToolName> {
  return bookingTools.session(turn, () => bookingWorkflow.tools(turn));
}

/** 仅列出某个状态下发给模型的定义，不能执行。 */
export function availableTools(inventory?: Inventory, flow: Workflow = openFlow): FunctionTool[] {
  const unavailable = () => { throw new Error('这里只能查看工具定义。'); };
  return bookingSession({ flow, inventory, propose: unavailable, clarify: unavailable }).tools();
}
