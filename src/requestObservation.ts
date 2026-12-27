import type { CardPayResult, CreateOrderResult, MatrixData, OptimumDiscountResult } from './api.ts';

export type ObservedCell = {
  court: string;
  start: string;
  end: string;
  price: number;
  inventory: number;
  open: boolean;
  locked: boolean;
  own: boolean;
};

export type RequestObservation = {
  kind: 'request' | 'sending';
  api: string;
  sent: number;
  received?: number;
  elapsedMs?: number;
  arrived?: number;
  code?: string;
  status?: number;
  pageNo?: number;
  pageSize?: number;
  cells?: ObservedCell[];
  original?: number;
  amount?: number;
  card?: boolean;
  created?: number;
  orderStatus?: string;
};

/** 与调度的 localNow() 使用同一时间基准，校时偏差只在生成报告时加一次。 */
export function observationTiming(start: number, end?: number) {
  const sent = Math.round(performance.timeOrigin + start);
  if (end === undefined) return { sent };
  return { sent, received: Math.round(performance.timeOrigin + end), elapsedMs: end - start };
}

const prefix = 'mtop.sports.centre.c.';
const endpoints = new Set([
  'front.get.stadium.detail', 'user.my.info', 'reserve.queryDailySummary', 'reserve.matrix.price',
  'reserve.checkSelectedPiece', 'reserve.needPop', 'trade.discount.getTotalDiscountItems',
  'trade.order.condition.check', 'trade.order.create', 'trade.discount.optimumDiscountCalculate',
  'trade.pay.startCardPay', 'trade.order.queryById', 'order.getRefundMoneyByBooking',
  'trade.pay.startRefund', 'trade.order.close', 'trade.order.countByStatus',
]);

function nonnegative(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function snapshot(records: MatrixData['records']): ObservedCell[] {
  const cells: ObservedCell[] = [];
  for (const court of records) {
    if (typeof court?.name !== 'string' || !/^[ABV]\d{1,2}$/.test(court.name) || !Array.isArray(court.rowList)) continue;
    for (const row of court.rowList) {
      if (!row || typeof row.startTime !== 'string' || typeof row.endTime !== 'string' ||
          !time.test(row.startTime) || !time.test(row.endTime) || row.startTime >= row.endTime ||
          !nonnegative(row.price) || !nonnegative(row.inventory) || typeof row.inSell !== 'string') continue;
      cells.push({
        court: court.name, start: row.startTime, end: row.endTime, price: row.price, inventory: row.inventory,
        open: row.inSell === 'AVALIABLE_FOR_SALE' && row.overdue !== true, locked: row.lock === true, own: !!row.curUserOrder,
      });
    }
  }
  return cells;
}

function hasCard(items: unknown): boolean {
  if (typeof items === 'string') {
    try { items = JSON.parse(items); } catch { return false; }
  }
  return Array.isArray(items) && items.some(item => item?.discountType === 'CARDS');
}

/** 只投影复盘字段，不能透传请求体、错误原文、卡号、订单号、traceId 或会话信息。 */
export function observeRequest(
  sink: (event: RequestObservation) => void,
  api: string,
  data: Record<string, unknown>,
  timing: Pick<RequestObservation, 'sent' | 'received' | 'elapsedMs' | 'status' | 'code'>,
  response?: Record<string, unknown>,
): void {
  try {
    const name = api.startsWith(prefix) ? api.slice(prefix.length) : '';
    if (timing.received === undefined && name !== 'trade.order.create' && name !== 'trade.pay.startCardPay') return;
    const event: RequestObservation = {
      kind: timing.received === undefined ? 'sending' : 'request',
      api: endpoints.has(name) ? name : 'other',
      ...timing,
    };
    const trace = response?.traceId;
    const arrived = typeof trace === 'string' && /^[0-9a-f]{8}(\d{13})/i.exec(trace);
    if (arrived) event.arrived = Number(arrived[1]);
    if (event.kind === 'request' && !event.code) {
      const ret = Array.isArray(response?.ret) ? response.ret : [];
      const code = ret.length === 1 && typeof ret[0] === 'string' ? ret[0].split('::', 1)[0] : '';
      event.code = /^(SUCCESS|FAIL_[A-Z_]{1,90})$/.test(code) ? code : 'UNKNOWN';
    }
    if (name === 'reserve.matrix.price') {
      if (nonnegative(data.pageNo)) event.pageNo = data.pageNo;
      if (nonnegative(data.pageSize)) event.pageSize = data.pageSize;
      const records = (response?.data as MatrixData | undefined)?.records;
      if (event.code === 'SUCCESS' && Array.isArray(records)) event.cells = snapshot(records);
    } else if (name === 'trade.order.create') {
      if (nonnegative(data.totalAmount)) event.original = data.totalAmount;
      if (nonnegative(data.payment)) event.amount = data.payment;
      event.card = hasCard(data.discountItems);
      const order = (response?.data as CreateOrderResult | undefined)?.order;
      if (order && ['UNPAID','PAID','CLOSED'].includes(order.status)) event.orderStatus = order.status;
      if (order && nonnegative(order.gmtCreate) && order.gmtCreate >= 1e12 && order.gmtCreate < 1e13) event.created = order.gmtCreate;
    } else if (name === 'trade.discount.optimumDiscountCalculate') {
      const discount = (response?.data as { discountInOrderDetail?: OptimumDiscountResult } | undefined)?.discountInOrderDetail;
      const original = discount?.originPrice ?? data.originalPrice;
      if (nonnegative(original)) event.original = original;
      if (nonnegative(discount?.discountedPrice)) event.amount = discount.discountedPrice;
      if (discount) event.card = hasCard(discount.discountItems);
    } else if (name === 'trade.pay.startCardPay') {
      const result = response?.data as CardPayResult | undefined;
      if (nonnegative(result?.payment)) event.amount = result.payment;
      if (result && ['UNPAID','PAID','CLOSED','PROCESSING','FAILED'].includes(result.status)) event.orderStatus = result.status;
    }
    const pending: unknown = sink(event);
    if (pending instanceof Promise) void pending.catch(() => {});
  } catch {
    // 复盘异常不能影响原始请求、响应或重试判断。
  }
}
