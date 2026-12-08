import type { Api, MatrixCourt, OrderInfo } from './api.ts';
import type { AppConfig } from './config.ts';
import { buildOrderPayload, type OrderPayload } from './orderPayload.ts';
import { select, type Cell, type Plan, type Selection } from './select.ts';
import { money } from './util.ts';

/** CLI 和本地服务共用的订场流程，避免两处实现漂移 */

export async function fetchMatrix(
  api: Api,
  config: AppConfig,
  date: string,
): Promise<MatrixCourt[]> {
  const data = await api.matrixPrice({
    stadiumId: config.stadiumId,
    propertyValueId: config.propertyValueId,
    date,
  });
  return data?.records ?? [];
}

export function pickSelection(records: MatrixCourt[], plan: Plan): Selection | null {
  return records.length ? select(records, plan) : null;
}

export type PlaceOrderOptions = {
  date: string;
  cells: Cell[];
  mobile: string;
  /** 账户有券时仍然按原价下单 */
  ignoreDiscounts?: boolean;
  onStep?: (message: string) => void;
};

export type PlacedOrder = {
  order: OrderInfo;
  payload: OrderPayload;
  cancelAt: number;
};

export async function placeOrder(
  api: Api,
  config: AppConfig,
  options: PlaceOrderOptions,
): Promise<PlacedOrder> {
  const step = options.onStep ?? (() => {});
  const { cells, date, mobile } = options;

  const check = await api.checkSelectedPiece({
    stadiumId: config.stadiumId,
    reserveItems: cells.map((c) => ({
      reserveId: c.reserveId,
      commoditySkuId: c.sku,
      pieceId: c.pieceId,
      reservePrice: c.price,
    })),
  });
  if (!check.canReserve) throw new Error(`场次校验没通过：${check.message ?? '可能刚被订走'}`);
  step(`场次校验通过（服务端计价 ${money(check.orderPrice.discountedPrice)}）`);

  const skus = [...new Set(cells.map((c) => c.sku))];
  const condition = await api.conditionCheck({ commoditySkuIds: skus });
  if (!condition.isPass) {
    throw new Error(
      `下单前置校验没通过：${condition.notPassMsg ?? condition.notPassCode ?? '未知原因'}`,
    );
  }
  step('下单前置校验通过');

  const discounts = await api.totalDiscountItems({
    stadiumId: config.stadiumId,
    commoditySkuIds: skus,
    originalPrice: check.orderPrice.originPrice,
  });
  if ((discounts.discountItems ?? []).length > 0 && !options.ignoreDiscounts) {
    throw new Error('账户有可用优惠，本流程不会自动选券；要按原价下单请显式忽略优惠');
  }

  const payload = buildOrderPayload({
    stadiumId: config.stadiumId,
    date,
    contactMobile: mobile,
    cells,
  });

  const result = await api.createOrder({ data: payload.data, sign: payload.sign });
  const order = result.order;
  step(`建单成功 ${order.orderId}（${order.status} ${money(order.price)}）`);

  return {
    order,
    payload,
    cancelAt: order.orderCancelTime || payload.timestamp + 15 * 60_000,
  };
}
