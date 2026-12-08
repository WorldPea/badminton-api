import { createHash } from 'node:crypto';

/**
 * 下单签名。来自 wxapkg 解包，Orders 分包 index 页：
 *
 *   const r = { ...{ reserveIds, contactMobile }, timestamp, nonce };
 *   sign = SHA256(JSON.stringify(r) + "sports-gym-client").toString();  // 64 位十六进制
 *
 * 注意两点：
 * 1. 字符串是 JS 对象按插入顺序序列化的结果，字段顺序必须是
 *    reserveIds → contactMobile → timestamp → nonce，否则服务端校验不过。
 * 2. 末尾的 "sports-gym-client" 是小程序里写死的常量，和滑块、设备指纹都无关。
 */

const CLIENT_SALT = 'sports-gym-client';

export type OrderSignInput = {
  reserveIds: string[];
  contactMobile: string;
  timestamp: number;
  nonce: string;
};

/** 小程序用 Math.random().toString(36) 取 10 位小写字母数字 */
export function makeNonce(length = 10): string {
  let s = '';
  while (s.length < length) s += Math.random().toString(36).slice(2);
  return s.slice(0, length);
}

export function orderSignPayload(input: OrderSignInput): string {
  return JSON.stringify({
    reserveIds: input.reserveIds,
    contactMobile: input.contactMobile,
    timestamp: input.timestamp,
    nonce: input.nonce,
  });
}

export function orderSign(input: OrderSignInput): string {
  return createHash('sha256').update(orderSignPayload(input) + CLIENT_SALT, 'utf8').digest('hex');
}
