import type { MtopClient } from './mtop.ts';

/** 乐动力小程序里用到的接口，签名与参数结构全部对齐 2026-12-08 抓包 */

const PREFIX = 'mtop.sports.centre.c.';

export type DailySummaryItem = {
  date: number;
  canReserve: boolean;
  reserveStatus: number;
  usableNum: number;
  earliestPiece?: { startTime: string; endTime: string; price: number; reserveId: string } | null;
  minPrice?: { discountedPrice: number; originPrice: number } | null;
};

export type MatrixRow = {
  startTime: string;
  endTime: string;
  inventory: number;
  price: number;
  originPrice: number;
  pieceId: number;
  reserveId: string;
  commodityId: string;
  mergedCells: number;
  inSell: string;
  lock: boolean;
  overdue: boolean;
  curUserOrder: unknown;
};

export type MatrixCourt = {
  name: string;
  capacity: number;
  rowList: MatrixRow[];
};

export type MatrixData = {
  records: MatrixCourt[];
  total?: number;
};

export type ReserveItemRequest = {
  reserveCalculateType: 'PIECE_ORDER';
  commoditySkuId: string;
  reservePrice: number;
  reserveId: string;
  startDate: string;
  endDate: string;
  startTime: string;
  endTime: string;
};

export type CheckSelectedResult = {
  canReserve: boolean;
  message: string | null;
  orderPrice: {
    originPrice: number;
    discountedPrice: number;
    reserveItemPriceList: {
      reserveId: string;
      commoditySkuId: string;
      originPrice: number;
      discountedPrice: number;
      discountInfo: unknown;
    }[];
  };
};

export type ConditionCheckResult = {
  isPass: boolean;
  notPassCode?: string | null;
  notPassMsg?: string | null;
  notPassContent?: string | null;
  exceptionType?: string | null;
};

export type DiscountItemsResult = {
  discountItems: unknown[];
};

export type SubOrder = {
  subOrderId: string;
  itemId: string;
  commoditySkuId: string;
  commoditySkuTitle: string;
  commoditySkuAmount: number;
  commoditySkuPrice: number;
  refundStatus: string;
  status?: string;
};

export type OrderInfo = {
  orderId: string;
  status: string;
  price: number;
  payment: number;
  orderType: string;
  gmtCreate: number;
  /** 未支付订单的自动取消时间（毫秒）；下单后 15 分钟 */
  orderCancelTime: number;
  refundStatus: string;
  refund: number;
  subOrders: SubOrder[];
  stadiumName?: string;
  contactMobile?: string;
  /** 场馆所属公司；储值卡支付时作为 franchiseCompanyId 传回 */
  companyId?: number;
};

/** 优惠项（储值卡、券等）；建单和储值卡支付时原样回传，只读取下面几个字段 */
export type DiscountItem = {
  discountType: string;
  /** 卡号/券码，储值卡支付时作 cardId */
  code: string;
  name?: string;
  actualDiscountAmount: number;
  [key: string]: unknown;
};

export type OptimumDiscountResult = {
  discountItems: DiscountItem[];
  /** 折后应付（分） */
  discountedPrice: number;
  originPrice: number;
};

export type CardPayResult = {
  status: string;
  /** 实付（分） */
  payment: number;
  cardShowInfo?: { balance?: number; cardName?: string } | null;
};

export type CreateOrderResult = {
  order: OrderInfo;
  commoditySkuItems?: unknown[];
  supportRefund?: boolean;
  stadium?: unknown;
  /** 网关 traceId（响应顶层），里面带网关收到请求的毫秒时刻，狙击用来记到达时刻 */
  traceId?: string;
};

export type RefundPreview = {
  subOrderId: string;
  refundMoney: number;
  payment: number;
  refundStatus: string;
  courtName?: string;
  startLocalDate?: string;
  startTime?: string;
  endTime?: string;
  pieceId?: number;
  commoditySkuId?: string;
};

export type RefundResult = {
  refundId: string;
  amount: number;
  status: string;
  refundMethod: string;
  chargeId?: string;
  subOrderId: string;
  failureMessage?: string | null;
};

export type StadiumDetail = {
  name: string;
  address: string;
  workdayTime: string;
  weekendTime: string;
  businessStatus: string;
  stayInPeopleNum?: number;
};

export type Api = ReturnType<typeof createApi>;

export function createApi(mtop: MtopClient) {
  const call = <T>(api: string, v: string, data: Record<string, unknown> = {}) =>
    mtop.call<T>(api, v, data);

  return {
    /** 场馆详情：doctor 用它验证登录态最划算（返回小、无副作用） */
    async stadiumDetail(stadiumId: number): Promise<StadiumDetail> {
      const { data } = await call<StadiumDetail>(`${PREFIX}front.get.stadium.detail`, '1.0', {
        stadiumId,
      });
      return data;
    },

    /** 详情页那排日期卡片，7 天 */
    async dailySummary(stadiumId: number): Promise<DailySummaryItem[]> {
      const { data } = await call<{ result: { dailySummaryList: DailySummaryItem[] }[] }>(
        `${PREFIX}reserve.queryDailySummary`,
        '1.0',
        { stadiumId },
      );
      return data?.result?.[0]?.dailySummaryList ?? [];
    },

    /** 场次矩阵：每块场每个时段能不能订、多少钱 */
    async matrixPrice(params: {
      stadiumId: number;
      propertyValueId: number;
      date: string;
      pageNo?: number;
      pageSize?: number;
    }): Promise<MatrixData> {
      const { data } = await call<MatrixData>(`${PREFIX}reserve.matrix.price`, '1.0', {
        date: params.date,
        pageNo: params.pageNo ?? 0,
        pageSize: params.pageSize ?? 200,
        stadiumId: params.stadiumId,
        propertyValueId: params.propertyValueId,
      });
      return data;
    },

    /** 下单前校验选中的场次是否还有货 */
    async checkSelectedPiece(params: {
      stadiumId: number;
      reserveItems: { reserveId: string; commoditySkuId: string; pieceId: number; reservePrice: number }[];
    }): Promise<CheckSelectedResult> {
      const { data } = await call<CheckSelectedResult>(
        `${PREFIX}reserve.checkSelectedPiece`,
        '1.0',
        { reserveItems: params.reserveItems, stadiumId: params.stadiumId },
      );
      return data;
    },

    /** 要不要弹退款规则；顺便拿到购买须知原文 */
    async needPop(params: {
      stadiumId: number;
      reserveItems: { reserveId: string; commoditySkuId: string; pieceId: number; reservePrice: number }[];
    }): Promise<{ needPopRefundRule: boolean; needPopRefundRuleSkuList: unknown[] }> {
      const { data } = await call<{ needPopRefundRule: boolean; needPopRefundRuleSkuList: unknown[] }>(
        `${PREFIX}reserve.needPop`,
        '1.0',
        { reserveItems: params.reserveItems, stadiumId: params.stadiumId },
      );
      return data;
    },

    /** 可用优惠（券/卡） */
    async totalDiscountItems(params: {
      stadiumId: number;
      commoditySkuIds: string[];
      originalPrice: number;
      queryType?: string;
    }): Promise<DiscountItemsResult> {
      const { data } = await call<DiscountItemsResult>(
        `${PREFIX}trade.discount.getTotalDiscountItems`,
        '1.0',
        {
          queryType: params.queryType ?? 'IN_ORDER',
          stadiumId: params.stadiumId,
          commoditySkuIds: params.commoditySkuIds,
          originalPrice: params.originalPrice,
        },
      );
      return data;
    },

    /** 下单前置校验（确认支付时点的那一下） */
    async conditionCheck(params: {
      commoditySkuIds: string[];
      isShowToast?: boolean;
    }): Promise<ConditionCheckResult> {
      const { data } = await call<ConditionCheckResult>(
        `${PREFIX}trade.order.condition.check`,
        '1.0',
        {
          commoditySkuIdList: params.commoditySkuIds,
          distributionRecommenderCheckRequest: null,
          isShowToast: params.isShowToast ?? false,
        },
      );
      return data;
    },

    /** 建单。额外要求 sign 请求头，见 orderSign.ts */
    async createOrder(params: {
      data: Record<string, unknown>;
      sign: string;
    }): Promise<CreateOrderResult> {
      const { data, raw } = await mtop.call<CreateOrderResult>(
        `${PREFIX}trade.order.create`,
        '2.0',
        params.data,
        { method: 'POST', headers: { sign: params.sign }, mutation: true },
      );
      return { ...data, traceId: typeof raw.traceId === 'string' ? raw.traceId : undefined };
    },

    /** 当前登录账号的资料；mobile 是账号绑定手机号，用来区分订单属于哪个账号 */
    async myInfo(): Promise<{ mobile?: string }> {
      const { data } = await call<{ mobile?: string }>(`${PREFIX}user.my.info`, '1.0', {});
      return data ?? {};
    },

    /** 小程序确认订单页的「最优优惠」计算：储值卡折扣在这里算出抵扣金额和折后应付 */
    async optimumDiscount(params: {
      stadiumId: number;
      reserveItems: ReserveItemRequest[];
      originalPrice: number;
    }): Promise<OptimumDiscountResult> {
      const { data } = await mtop.call<{ discountInOrderDetail: OptimumDiscountResult }>(
        `${PREFIX}trade.discount.optimumDiscountCalculate`,
        '1.0',
        {
          stadiumId: params.stadiumId,
          calculateDimension: 'BY_ORDER_RESERVE',
          reserveItems: params.reserveItems,
          originalPrice: params.originalPrice,
        },
        { method: 'POST' },
      );
      return data.discountInOrderDetail;
    },

    /** 用储值卡余额支付已建好的订单（小程序建单后紧接着自动调用） */
    async startCardPay(params: {
      orderId: string;
      franchiseCompanyId: number;
      selectedDiscountItems: DiscountItem[];
      cardId: string;
    }): Promise<CardPayResult> {
      const { data } = await mtop.call<CardPayResult>(
        `${PREFIX}trade.pay.startCardPay`,
        '1.0',
        {
          orderId: params.orderId,
          franchiseCompanyId: params.franchiseCompanyId,
          selectedDiscountItems: params.selectedDiscountItems,
          tyingSelectedDiscountItems: [],
          cardId: params.cardId,
        },
        { method: 'POST', mutation: true },
      );
      return data;
    },

    async orderById(orderId: string): Promise<{ order: OrderInfo }> {
      const { data } = await call<{ order: OrderInfo }>(`${PREFIX}trade.order.queryById`, '1.0', {
        orderId,
      });
      return data;
    },

    /** 按场次查能退多少，返回每个子订单的 subOrderId 和可退金额 */
    async refundMoneyByBooking(orderId: string): Promise<
      {
        subOrderId: string;
        refundMoney: number;
        payment: number;
        refundStatus: string;
        courtName?: string;
        startLocalDate?: string;
        startTime?: string;
        endTime?: string;
        pieceId?: number;
        commoditySkuId?: string;
      }[]
    > {
      const { data } = await call<{ result: RefundPreview[] }>(
        `${PREFIX}order.getRefundMoneyByBooking`,
        '1.0',
        { orderId },
      );
      return data?.result ?? [];
    },

    /** 发起退款（原路退回）。已支付订单的「取消」就是这一个请求 */
    async startRefund(params: {
      orderId: string;
      subOrderIds: string[];
      reason?: string;
      refundMethod?: 'ORIGIN';
    }): Promise<
      {
        refundId: string;
        amount: number;
        status: string;
        refundMethod: string;
        subOrderId: string;
        failureMessage?: string | null;
      }[]
    > {
      const { data } = await mtop.call<{ result: RefundResult[] }>(
        `${PREFIX}trade.pay.startRefund`,
        '1.0',
        {
          orderId: params.orderId,
          subOrderIdList: params.subOrderIds,
          refundMethod: params.refundMethod ?? 'ORIGIN',
          reason: params.reason ?? '用户主动申请退款',
        },
        { mutation: true },
      );
      return data?.result ?? [];
    },

    /** 取消未支付订单，释放场次 */
    async closeOrder(orderId: string): Promise<boolean> {
      const { data } = await mtop.call<{ result: boolean }>(
        `${PREFIX}trade.order.close`, '1.0', { orderId }, { mutation: true },
      );
      return data?.result === true;
    },

    /** 「我的」页各状态订单数 */
    async orderCountByStatus(): Promise<Record<string, number>> {
      const { data } = await call<Record<string, number>>(
        `${PREFIX}trade.order.countByStatus`,
        '1.0',
        {
          productTypeList: [
            'NUM_TICKET',
            'WELFARE_TICKET',
            'BOOKING',
            'COURSE',
            'DURATION_CARD',
            'NUM_CARD',
            'POINT_CARD',
            'STORE_VALUE_CARD',
            'STORE_DISCOUNT_CARD',
            'AGREEMENT',
            'RETAIL',
            'SERVICE_CHARGE',
            'PIECE_SHARE_ACTIVITY',
          ],
        },
      );
      return data;
    },
  };
}
