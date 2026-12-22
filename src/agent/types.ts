import type { MatrixCourt } from '../api.ts';
import type { AppConfig } from '../config.ts';
import type { Cell } from '../select.ts';

export type JsonObject = Record<string, unknown>;

/** HTTP 入口仅投影这三个配置项。maxPrice 保留系统配置中的分值。 */
export type AgentConfig = Pick<AppConfig, 'stadiumId' | 'release' | 'maxPrice'>;
export type AgentSettings = { url: URL; model: string; apiKey: string };

/** 工具循环只接收两个读操作。quote 返回整单折后价（分），无合格报价时返回 null。 */
export type AgentReads = {
  matrix: (date: string) => Promise<MatrixCourt[]>;
  quote: (date: string, cells: Cell[]) => Promise<number | null>;
};

export type AgentOptions = { reads: AgentReads; send?: typeof fetch; now?: number };

export type ToolName =
  | 'ask' | 'previewBooking' | 'prepareBooking' | 'queryCardPrice'
  | 'prepareWatchTask' | 'prepareReleaseTask' | 'queryAvailableCourts'
  | 'getStadiumInfo' | 'getBookingRules' | 'checkLoginStatus' | 'listTasks'
  | 'listOrders' | 'prepareCancelTask' | 'prepareRefund';

export type FunctionTool = {
  type: 'function';
  function: {
    name: ToolName;
    description: string;
    parameters: { type: 'object'; properties: JsonObject; required: string[]; additionalProperties: false };
  };
};

/** 只保留下一轮必须回传的工具调用信息，模型正文不会进入对话历史。 */
export type ToolCall = {
  id: string;
  name: ToolName;
  args: JsonObject;
  message: {
    role: 'assistant';
    content: null;
    tool_calls: [{ id: string; type: 'function'; function: { name: ToolName; arguments: string } }];
  };
};

export type AgentMessage =
  | { role: 'system' | 'user' | 'assistant'; content: string }
  | ToolCall['message']
  | { role: 'tool'; tool_call_id: string; content: string };

export type BookingAction = 'preview' | 'book' | 'release' | 'watch';
export type ViewAction = 'tasks' | 'orders' | 'stadium' | 'login' | 'rules' | 'cancelTaskPreview' | 'refundPreview';

export type ToolDefinition = {
  description: string;
  properties: JsonObject;
  required: string[];
} & (
  | { kind: 'ask' }
  | { kind: 'booking'; action: BookingAction }
  | { kind: 'view'; action: ViewAction }
);

/** 与网页预约表单同口径。草稿不携带手机号、建单确认或扣卡授权。 */
export type BookingParams = {
  date: string;
  window: [string, string];
  courts: string[];
  courtsNeeded: number;
  /** 整单原价上限（元）。 */
  maxPrice?: number;
  mode?: 'release' | 'watch';
  daysBefore?: number;
  at?: string;
  /** 场馆当地时间，YYYY-MM-DDTHH:mm。 */
  until?: string;
  intervalMs?: number;
};

export type Inventory = {
  status: 'available' | 'insufficient' | 'notOnSale' | 'overBudget';
  available: string[];
  selected: string[];
  /** 试算原价（分）。 */
  totalPrice?: number;
  /** 整单卡价（分）。未查时省略，查过但没有合格报价时为 null。 */
  cardPrice?: number | null;
};

/** cells 包含场次标识，仅供本次请求在本地询价。 */
export type InventorySnapshot = { info: Inventory; cells: Cell[] };

export type BookingDraft = {
  action: BookingAction;
  params: BookingParams;
  timing: string;
  /** 草稿失效时刻，Unix 毫秒。 */
  expiresAt: number;
  stadiumId: number;
};

export type AgentReply =
  | { action: 'ask'; text: string }
  | { action: ViewAction; date?: string }
  | (BookingDraft & { inventory?: Inventory });
