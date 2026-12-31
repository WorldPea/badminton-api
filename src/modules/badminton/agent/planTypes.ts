import type { ToolName } from './types.ts';

export type PlanToolName = 'planBooking' | 'ask' | 'explain' | Extract<ToolName,
  'getStadiumInfo' | 'getBookingRules' | 'checkLoginStatus' | 'listTasks' | 'listOrders' | 'prepareCancelTask' | 'prepareRefund'>;

/** 模型只表达用户条件。金额单位为元，动作依据必须来自用户原话。 */
export type BookingPlan = {
  operation: 'new' | 'supplement' | 'modify';
  mode?: 'preview' | 'book' | 'release' | 'watch' | 'conditional';
  date?: string;
  window?: [string, string];
  windows?: [string, string][];
  courts?: string[];
  courtsNeeded?: number;
  ifAvailable?: 'book' | 'preview';
  ifInsufficient?: 'watch' | 'preview';
  shortBy?: number;
  ifNotOnSale?: 'release' | 'preview';
  bookText?: string;
  watchText?: string;
  releaseText?: string;
  maxPrice?: number;
  cardMaxYuan?: number;
  cardStrict?: boolean;
  needQuote?: boolean;
  daysBefore?: number;
  at?: string;
  until?: string;
  intervalSeconds?: number;
  excludeCourts?: string[];
  useSelected?: boolean;
  usePreferences?: boolean;
  clearFields?: ('maxPrice' | 'cardMaxYuan' | 'until' | 'intervalSeconds' | 'daysBefore' | 'at')[];
};
