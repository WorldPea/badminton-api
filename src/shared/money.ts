/** 网页和命令行传元，交易与上限按分比较。不能把多余的小数位静默舍入。 */
export function yuanToCents(value: unknown, ceiling: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(ceiling)) throw new Error('金额格式错误');
  const cents = Math.round(value * 100);
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents / 100 !== value || cents > ceiling) {
    throw new Error('金额无效或超过上限');
  }
  return cents;
}
