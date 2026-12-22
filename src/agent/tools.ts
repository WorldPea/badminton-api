import type { MatrixCourt } from '../api.ts';
import { pickSelection } from '../domain.ts';
import { isBookable, tileCourt, type Cell } from '../select.ts';
import { questions, type BookingParams } from './draft.ts';
import type { FunctionTool } from './client.ts';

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
type Fields = Record<string, unknown>;
function tool(name: string, description: string, properties: Fields = {}, required: string[] = []): FunctionTool {
  const parameters = { type: 'object', properties, required, additionalProperties: false };
  return { type: 'function', function: { name, description, parameters } };
}

const ask = tool('ask', '缺少条件或请求不支持的操作时追问', {
  field: { type: 'string', enum: Object.keys(questions) },
}, ['field']);

// 首轮之后不再向模型开放日期、候选、数量和限额字段，避免查询与方案的约束不一致。
export function availableTools(found?: Inventory) {
  const booking = (name: string, description: string, extra: Fields = {}) => found
    ? tool(name, description + '，沿用查询条件', extra)
    : tool(name, description, { ...plan, ...extra }, ['date', 'window', 'courts', 'courtsNeeded']);
  const tools = [ask, booking('previewBooking', '仅展示试算或查询结果，不生成建单或任务卡')];
  if (!found || found.status === 'available') {
    if (found?.cardPrice !== null) tools.push(booking('prepareBooking', '生成立即订场确认卡'));
    if (found?.cardPrice === undefined) tools.push(booking('queryCardPrice', '查询整单储值卡报价，不能付款'));
  }
  if (!found || found.status === 'insufficient') tools.push(booking('prepareWatchTask', '生成捡漏任务确认卡', watch));
  if (!found || found.status === 'notOnSale') tools.push(booking('prepareReleaseTask', '生成定时开抢任务确认卡', release));
  if (!found) tools.push(
    booking('queryAvailableCourts', '条件预约第一步，查询实时库存，再决定下一步'),
    tool('getStadiumInfo', '查看当前场馆信息、地址及营业时间'),
    tool('getBookingRules', '查看本系统的预约限制、开售及捡漏规则'),
    tool('checkLoginStatus', '检查场馆登录状态'),
    tool('listTasks', '查看当前任务，可按打球日期筛选', { date }),
    tool('listOrders', '查看当前账号最近的本地订单摘要，可按打球日期筛选', { date }),
    tool('prepareCancelTask', '按打球日期准备取消任务，仍需人工核对', { date }, ['date']),
    tool('prepareRefund', '按打球日期预览订单可退金额，仍需人工核对', { date }, ['date']),
  );
  return tools;
}

export type AgentReads = {
  matrix: (date: string) => Promise<MatrixCourt[]>;
  quote: (date: string, cells: Cell[]) => Promise<number | null>;
};

export type Inventory = {
  status: 'available' | 'insufficient' | 'notOnSale' | 'overBudget';
  available: string[];
  selected: string[];
  totalPrice?: number;
  cardPrice?: number | null;
};

export async function inspectCourts(p: BookingParams, reads: AgentReads) {
  const records = await reads.matrix(p.date);
  const [start, end] = p.window;
  const available: string[] = [];
  let allOnSale = true;
  for (const name of p.courts) {
    const matches = records.filter(c => c.name === name);
    if (matches.length !== 1) throw new Error('场地数据不完整');
    const court = matches[0];
    const rows = court.rowList.filter(r => r.startTime < end && r.endTime > start)
      .sort((a, b) => a.startTime.localeCompare(b.startTime));
    // 只有完整且已开售的窗口，才可以据此建议捡漏。半张矩阵不能当作售罄。
    let cursor = start;
    for (const row of rows) {
      if (row.startTime !== cursor || row.endTime <= cursor || row.curUserOrder) throw new Error('时段不完整或已有订单');
      cursor = row.endTime;
      if (row.inSell === 'NO_AVALIABLE_FOR_SALE') allOnSale = false;
      else if (row.inSell !== 'AVALIABLE_FOR_SALE' || (row.inventory !== 0 && row.inventory !== 1))
        throw new Error('场次状态不明');
    }
    if (cursor !== end) throw new Error('时段不完整');
    if (rows.every(isBookable)) {
      if (!tileCourt(court, p.window)) throw new Error('场次价格或标识不完整');
      available.push(name);
    }
  }
  const selection = pickSelection(records, { windows: [p.window], courts: p.courts, courtsNeeded: p.courtsNeeded });
  const info: Inventory = {
    status: !selection ? (allOnSale ? 'insufficient' : 'notOnSale')
      : p.maxPrice != null && selection.totalPrice > Math.round(p.maxPrice * 100) ? 'overBudget' : 'available',
    available, selected: selection?.plans.map(item => item.court) ?? [], totalPrice: selection?.totalPrice,
  };
  return { info, cells: selection?.plans.flatMap(item => item.cells) ?? [] };
}
