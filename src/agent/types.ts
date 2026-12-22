import type { MatrixCourt } from '../api.ts';
import type { AppConfig } from '../config.ts';
import type * as Core from '../core/types.ts';
import type { Cell } from '../select.ts';
import type { Preferences } from './preferences.ts';

export type AgentSettings = Core.AgentSettings;
export type JsonObject = Core.JsonObject;

/** HTTP 入口仅投影这三个配置项。maxPrice 保留系统配置中的分值。 */
export type AgentConfig = Pick<AppConfig, 'stadiumId' | 'release' | 'maxPrice'>;

/** 工具循环只接收两个读操作。quote 返回整单折后价（分），无合格报价时返回 null。 */
export type AgentReads = {
  matrix: (date: string) => Promise<MatrixCourt[]>;
  quote: (date: string, cells: Cell[]) => Promise<number | null>;
};

export type AgentOptions = {
  reads: AgentReads;
  send?: typeof fetch;
  now?: number;
  readPreferences?: () => Preferences | undefined;
};

export type ToolName =
  | 'ask' | 'previewBooking' | 'prepareBooking' | 'queryCardPrice'
  | 'prepareWatchTask' | 'prepareReleaseTask' | 'queryAvailableCourts'
  | 'getStadiumInfo' | 'getBookingRules' | 'checkLoginStatus' | 'listTasks'
  | 'listOrders' | 'prepareCancelTask' | 'prepareRefund';

export type FunctionTool = Core.FunctionTool<ToolName>;
export type ToolCall = Core.ToolCall<ToolName>;
export type AgentMessage = Core.AgentMessage<ToolName>;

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

/** 整单卡价筛选条件。max 以分计，省略表示只要求有合格报价。它不是扣卡授权，也不是原价上限。 */
export type CardCondition = { max?: number } | 'unclear';

/** 从用户原话识别出的明确要求。open 表示没有识别到，由模型理解。 */
export type Workflow = {
  mode: 'open' | 'query' | 'conditional' | 'unclear';
  /** conditional 时用户说过的分支。 */
  book: boolean;
  watch: boolean;
  release: boolean;
  /** 要求来自最新一条消息，而不是沿用上文。 */
  latest: boolean;
  card?: CardCondition;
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
  /** 普通对话的回答，页面只展示，不含任何订场条件。 */
  | { action: 'text'; text: string }
  | { action: ViewAction; date?: string }
  | (BookingDraft & { inventory?: Inventory });
