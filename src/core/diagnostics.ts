/** 只用于诊断与通知。交易、查单、退款仍使用原始标识。 */
export function orderTail(id: unknown) {
  const value = typeof id === 'string' || Number.isSafeInteger(id) ? String(id) : '';
  return /^[a-z0-9_-]{8,}$/i.test(value) ? '…' + value.slice(-4) : '***';
}

export function redact(text: string): string {
  if (typeof text !== 'string') return '诊断信息不可用';
  return text
    .replace(/https?:\/\/[^\s"']+\?[^\s"']+/gi, '[已隐藏请求地址]')
    .replace(/\b(?:authorization|(?:set-)?cookie)\s*["']?\s*[:=][^\r\n]*/gi, '[已隐藏请求头]')
    .replace(/\b(?:x[-_]?centre[-_]?token|(?:alty[-_]?)?sso[-_]?token|_m_h5_tk(?:_enc)?|(?:(?:access|refresh)[-_]?)?token|api[-_ ]?key|serverChanKey|password|secret|sign|cardId|(?:sub)?orderId|refundId|(?:contact)?mobile|c)\b["']?\s*[:=]\s*(?:"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|[^\s,，&}]+)/gi, '[已隐藏字段]')
    .replace(/\b(?:Bearer\s+[^\s"',]+|sk-[\w-]{8,}|SCT[a-z0-9]{10,})/gi, '***')
    .replace(/((?:订单号?|建单成功|建单|退款单号?)\s*[:：]?\s*)([a-z0-9_-]{6,})/gi, (_, prefix, id) => prefix + orderTail(id))
    .replace(/(?<!\d)1[3-9](?:[ -]?\d){9}(?!\d)|\d{15,}/g, '***');
}
