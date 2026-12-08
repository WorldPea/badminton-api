import { encodeData } from './mtop.ts';
import { makeNonce, orderSign } from './orderSign.ts';
import { toMinutes, type Cell } from './select.ts';

/**
 * 构造 trade.order.create 的请求体，返回的 data 已经是线上格式：
 * 顶层数组/对象都转成了 JSON 字符串（抓包里的双重编码）。
 * 字段顺序、字段名逐个对齐 2026-12-08 12:00:52 那次真实下单。
 */

export const DIS_POINT = 'a21i0.brand_miniapp_order_site.order_view.order_btn';

export type OrderPayloadInput = {
  stadiumId: number;
  date: string;
  contactMobile: string;
  cells: Cell[];
  /** 测试用，指定就不生成 */
  timestamp?: number;
  nonce?: string;
};

export type OrderPayload = {
  data: Record<string, unknown>;
  sign: string;
  timestamp: number;
  nonce: string;
  reserveIds: string[];
  total: number;
};

export function buildOrderPayload(input: OrderPayloadInput): OrderPayload {
  const timestamp = input.timestamp ?? Date.now();
  const nonce = input.nonce ?? makeNonce(10);
  const reserveIds = input.cells.map((c) => c.reserveId);
  const total = input.cells.reduce((sum, c) => sum + c.price, 0);
  const skus = [...new Set(input.cells.map((c) => c.sku))];

  const requestItems = skus.map((sku) => ({
    commoditySkuId: sku,
    amount: input.cells
      .filter((c) => c.sku === sku)
      .reduce((n, c) => n + (toMinutes(c.endTime) - toMinutes(c.startTime)) / 60, 0),
  }));

  const data = {
    stadiumId: input.stadiumId,
    totalAmount: total,
    mainTotalPayment: total,
    payment: total,
    discountItems: [] as unknown[],
    tyingDiscountItems: [] as unknown[],
    requestItems,
    reserveItems: input.cells.map((c) => ({
      reserveCalculateType: 'PIECE_ORDER',
      commoditySkuId: c.sku,
      reservePrice: c.price,
      reserveId: c.reserveId,
      startDate: input.date,
      endDate: input.date,
      startTime: c.startTime,
      endTime: c.endTime,
    })),
    contactMobile: input.contactMobile,
    businessInfo: { reserveIds },
    disPoint: DIS_POINT,
    timestamp,
    nonce,
  };

  return {
    data: encodeData(data),
    sign: orderSign({ reserveIds, contactMobile: input.contactMobile, timestamp, nonce }),
    timestamp,
    nonce,
    reserveIds,
    total,
  };
}
