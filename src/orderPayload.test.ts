import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildOrderPayload, DIS_POINT } from './orderPayload.ts';
import { orderSignPayload } from './orderSign.ts';

/**
 * 基准数据来自 2026-12-08 12:00:52 那次真实下单（12-10 17:00 B7，¥80），
 * 除了打码的 contactMobile。用它保证我们拼的请求体和小程序发出的完全一致。
 */
const captured = {
  stadiumId: 2158,
  totalAmount: 8000,
  mainTotalPayment: 8000,
  payment: 8000,
  discountItems: '[]',
  tyingDiscountItems: '[]',
  requestItems: '[{"commoditySkuId":"2024061113163560844158920","amount":1}]',
  reserveItems:
    '[{"reserveCalculateType":"PIECE_ORDER","commoditySkuId":"2024061113163560844158920","reservePrice":8000,"reserveId":"202612101700180044002037_10","startDate":"2026-12-10","endDate":"2026-12-10","startTime":"17:00","endTime":"18:00"}]',
  contactMobile: '13800000000',
  businessInfo: '{"reserveIds":["202612101700180044002037_10"]}',
  disPoint: DIS_POINT,
  timestamp: 1796702452617,
  nonce: 'kzc0rud0y8',
};

const cells = [
  {
    court: 'B7',
    startTime: '17:00',
    endTime: '18:00',
    price: 8000,
    sku: '2024061113163560844158920',
    pieceId: 10123,
    reserveId: '202612101700180044002037_10',
  },
];

test('请求体与抓包逐字段一致', () => {
  const payload = buildOrderPayload({
    stadiumId: 2158,
    date: '2026-12-10',
    contactMobile: '13800000000',
    cells,
    timestamp: 1796702452617,
    nonce: 'kzc0rud0y8',
  });

  assert.deepEqual(payload.data, captured);
  assert.equal(Object.keys(payload.data).join(','), Object.keys(captured).join(','));
});

test('签名原文的字段顺序固定', () => {
  const text = orderSignPayload({
    reserveIds: ['a'],
    contactMobile: '13800000000',
    timestamp: 1,
    nonce: 'abc',
  });
  assert.equal(
    text,
    '{"reserveIds":["a"],"contactMobile":"13800000000","timestamp":1,"nonce":"abc"}',
  );
});

test('两块场四小时按 sku 汇总数量', () => {
  const two = [
    ...cells,
    { ...cells[0], startTime: '18:00', endTime: '19:00', reserveId: 'b' },
    { ...cells[0], court: 'B6', startTime: '17:00', endTime: '18:00', reserveId: 'c' },
    { ...cells[0], court: 'B6', startTime: '18:00', endTime: '19:00', reserveId: 'd' },
  ];
  const payload = buildOrderPayload({
    stadiumId: 2158,
    date: '2026-12-10',
    contactMobile: '13800000000',
    cells: two,
    timestamp: 1,
    nonce: 'abc',
  });
  assert.equal(payload.total, 32000);
  assert.equal(payload.data.requestItems, '[{"commoditySkuId":"2024061113163560844158920","amount":4}]');
  assert.equal(
    payload.data.businessInfo,
    '{"reserveIds":["202612101700180044002037_10","b","c","d"]}',
  );
});

test('2 小时合并格记 2 小时', () => {
  const payload = buildOrderPayload({
    stadiumId: 2158,
    date: '2026-12-10',
    contactMobile: '13800000000',
    cells: [{ ...cells[0], startTime: '20:00', endTime: '22:00', price: 25000, reserveId: 'z' }],
    timestamp: 1,
    nonce: 'abc',
  });
  assert.equal(payload.data.requestItems, '[{"commoditySkuId":"2024061113163560844158920","amount":2}]');
  assert.equal(payload.data.totalAmount, 25000);
});
