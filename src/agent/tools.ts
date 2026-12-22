import { canUseTool } from './policy.ts';
import { questions } from './prompt.ts';
import type { BookingAction, FunctionTool, Inventory, JsonObject, ToolDefinition, ToolName, ViewAction, Workflow } from './types.ts';

export { inspectCourts } from './inventory.ts';
export type { AgentReads, Inventory } from './types.ts';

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

function booking(action: BookingAction, description: string, properties: JsonObject = {}): ToolDefinition {
  return { kind: 'booking', action, description, properties, required: [] };
}

function view(action: ViewAction, description: string, properties: JsonObject = {}, required: string[] = []): ToolDefinition {
  return { kind: 'view', action, description, properties, required };
}

// 名称、参数与页面动作在同一处维护。kind 和 action 只供本地分派，不发给模型。
export const definitions: Record<ToolName, ToolDefinition> = {
  ask: {
    kind: 'ask', description: '缺少条件或请求不支持的操作时追问',
    properties: { field: { type: 'string', enum: Object.keys(questions) } }, required: ['field'],
  },
  previewBooking: booking('preview', '仅展示试算或查询结果，不生成建单或任务卡'),
  prepareBooking: booking('book', '生成立即订场确认卡'),
  queryCardPrice: booking('preview', '查询整单储值卡报价，不能付款'),
  prepareWatchTask: booking('watch', '生成捡漏任务确认卡', watch),
  prepareReleaseTask: booking('release', '生成定时开抢任务确认卡', release),
  queryAvailableCourts: booking('preview', '条件预约第一步，查询实时库存，再决定下一步'),
  getStadiumInfo: view('stadium', '查看当前场馆信息、地址及营业时间'),
  getBookingRules: view('rules', '查看本系统的预约限制、开售及捡漏规则'),
  checkLoginStatus: view('login', '检查场馆登录状态'),
  listTasks: view('tasks', '查看当前任务，可按打球日期筛选', { date }),
  listOrders: view('orders', '查看当前账号最近的本地订单摘要，可按打球日期筛选', { date }),
  prepareCancelTask: view('cancelTaskPreview', '按打球日期准备取消任务，仍需人工核对', { date }, ['date']),
  prepareRefund: view('refundPreview', '按打球日期预览订单可退金额，仍需人工核对', { date }, ['date']),
};

/** 后续轮次不再声明选场字段，client.ts 会拒绝模型额外传入的字段。 */
export function availableTools(found?: Inventory, flow?: Workflow): FunctionTool[] {
  const tools: FunctionTool[] = [];
  for (const name of Object.keys(definitions) as ToolName[]) {
    if (!canUseTool(name, found, flow)) continue;
    const spec = definitions[name];
    const firstPlan = spec.kind === 'booking' && !found;
    const description = spec.description + (spec.kind === 'booking' && found ? '，沿用查询条件' : '');
    const properties = firstPlan ? { ...plan, ...spec.properties } : spec.properties;
    const required = firstPlan ? ['date', 'window', 'courts', 'courtsNeeded'] : spec.required;
    tools.push({
      type: 'function',
      function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
    });
  }
  return tools;
}
