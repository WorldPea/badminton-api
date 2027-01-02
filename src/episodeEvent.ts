import type { BookingChoice, Plan } from './select.ts';

/** 仅新请求可获取的记录标记。没有账号凭据、订单标识或交易权限。 */
export type EpisodeTag = { profile: string; generation: string; stadiumId: number; propertyValueId: number };

export type EpisodeReason = 'ordered' | 'dry-run' | 'already-booked' | 'all-started' | 'not-on-sale' | 'not-enough'
  | 'over-price' | 'cancelled' | 'taken' | 'locked' | 'refused' | 'limited' | 'risk' | 'network' | 'login'
  | 'unknown' | 'interrupted' | 'error';

export type EpisodeEvent = {
  tag: EpisodeTag;
  at: number;
  date: string;
  mode: 'immediate' | 'release' | 'watch';
  plan: Pick<Plan, 'windows' | 'courts' | 'courtsNeeded' | 'choices' | 'zoneFirst'>;
  actual?: BookingChoice;
  reason: EpisodeReason;
  payment?: 'paid' | 'unpaid' | 'unknown';
  /** 只在内存里传给记录器，持久化前转成范围内的摘要。 */
  orderRef?: string;
};
