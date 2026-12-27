import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApi } from './api.ts';
import { MtopClient, MtopError } from './mtop.ts';
import type { RequestObservation } from './requestObservation.ts';
import type { Transport, TransportResponse } from './transport.ts';

const credentials = { c: 'private-token', xCentreToken: 'private-session', altySsoToken: 'private-auth' };
const query = { stadiumId: 1, propertyValueId: 2, date: '2026-12-19', pageNo: 1, pageSize: 9 };
const order = {
  data: {
    totalAmount: 25000, payment: 22000, discountItems: JSON.stringify([{ discountType: 'CARDS', code: 'private-card' }]),
    contactMobile: 'private-phone', nonce: 'private-nonce',
  },
  sign: 'private-sign',
};
const pay = { orderId: 'private-order', franchiseCompanyId: 1, selectedDiscountItems: [], cardId: 'private-card' };
function response(data: unknown, ret = 'SUCCESS::ok'): TransportResponse {
  return {
    text: JSON.stringify({ ret: [ret], data, c: 'private-replacement', traceId: '0123abcd1780000000123private-trace' }),
    status: 200, setCookies: ['private-cookie'],
  };
}

function fixture(transport: Transport, observer?: (event: RequestObservation) => void) {
  const events: RequestObservation[] = [];
  const client = new MtopClient({ ...credentials }, {
    transport,
    observe: event => {
      events.push(event);
      return observer?.(event);
    },
  });
  return { events, client, api: createApi(client) };
}

test('矩阵每次物理请求各记一次，保留可见库存与网关时间，排除凭证和本人订单明细', async () => {
  const row = {
    startTime: '14:00', endTime: '15:00', price: 12500, inventory: 1, inSell: 'AVALIABLE_FOR_SALE',
    lock: true, curUserOrder: { orderId: 'private-order' }, reserveId: 'private-reserve',
  };
  let calls = 0;
  const { api, events } = fixture(async () => {
    if (++calls === 1) return response({}, 'FAIL_SYS_TOKEN_EXPIRED::private-reason');
    return response({ records: [
      { name: 'B3', rowList: [row, { ...row, startTime: 'private-invalid' }] },
      { name: 'private-invalid', rowList: [row] },
    ] });
  });
  const result = await api.matrixPrice(query);
  assert.equal(calls, 2);
  assert.equal(result.records[0].rowList[0].reserveId, 'private-reserve');
  assert.deepEqual(events.map(e => [e.kind, e.api, e.code]), [
    ['request', 'reserve.matrix.price', 'FAIL_SYS_TOKEN_EXPIRED'],
    ['request', 'reserve.matrix.price', 'SUCCESS'],
  ]);
  const e = events[1];
  assert.equal(e.arrived, 1780000000123);
  assert.equal(e.status, 200);
  assert.equal(e.pageNo, 1);
  assert.equal(e.pageSize, 9);
  assert.ok(e.sent > 0 && e.received! >= e.sent && e.elapsedMs! >= 0);
  assert.deepEqual(e.cells, [{ court: 'B3', start: '14:00', end: '15:00',
    price: 12500, inventory: 1, open: true, locked: true, own: true }]);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('建单与支付先发送再观察，支付返回不记录余额与卡号', async () => {
  const sequence: string[] = [];
  const { api, events } = fixture(async () => {
    sequence.push('transport');
    return sequence.length === 1
      ? response({ order: { orderId: 'private-order', gmtCreate: 1780000000456, status: 'UNPAID' } })
      : response({ status: 'PAID', payment: 22000, cardShowInfo: { balance: 987654 } });
  }, event => sequence.push(event.kind));
  const created = await api.createOrder(order);
  assert.equal(created.order.orderId, 'private-order');
  await api.startCardPay(pay);
  assert.deepEqual(sequence, ['transport','sending','request','transport','sending','request']);
  assert.deepEqual(events.map(e => e.api), ['trade.order.create','trade.order.create','trade.pay.startCardPay','trade.pay.startCardPay']);
  assert.equal(events[0].sent, events[1].sent);
  assert.equal(events[0].received, undefined);
  assert.equal(events[1].original, 25000);
  assert.equal(events[1].amount, 22000);
  assert.equal(events[1].card, true);
  assert.equal(events[1].created, 1780000000456);
  assert.equal(events[1].orderStatus, 'UNPAID');
  assert.equal(events[3].amount, 22000);
  assert.equal(events[3].orderStatus, 'PAID');
  assert.doesNotMatch(JSON.stringify(events), /private|987654/);
});

test('询价只记录金额与是否储值卡，未付原价建单不伪造卡价', async () => {
  const { api, events } = fixture(async url => url.includes('optimumdiscountcalculate')
    ? response({ discountInOrderDetail: { originPrice: 25000, discountedPrice: 22000,
      discountItems: [{ discountType: 'CARDS', code: 'private-card' }] } })
    : response({ order: { orderId: 'private-order', status: 'UNPAID' } }));
  await api.optimumDiscount({ stadiumId: 1, reserveItems: [], originalPrice: 25000 });
  await api.createOrder({ data: { totalAmount: 25000, payment: 25000, discountItems: '[]' }, sign: 'private-sign' });
  assert.deepEqual(events.map(e => [e.kind, e.original, e.amount, e.card]), [
    ['request',25000,22000,true], ['sending',25000,25000,false], ['request',25000,25000,false],
  ]);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('失败记录原始标准码，写接口续期拒单不重发，观察器抛错不能覆盖原异常', async () => {
  let calls = 0;
  const { api, events } = fixture(async () => {
    calls++;
    return response({}, 'FAIL_SYS_TOKEN_EXPIRED::private-reason');
  }, () => { throw new Error('observer failure'); });
  await assert.rejects(api.startCardPay(pay), MtopError);
  assert.equal(calls, 1);
  assert.deepEqual(events.map(e => e.code), [undefined, 'FAIL_SYS_TOKEN_EXPIRED']);
  assert.equal(events[1].arrived, 1780000000123);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('传输失败与非 JSON 也能复盘，缺网关时刻不以本机时间代替', async () => {
  const failure = new Error('private-network-error');
  let calls = 0;
  const { api, events } = fixture(() => {
    if (++calls === 1) throw failure;
    if (calls === 2) return Promise.reject(failure);
    return Promise.resolve({ status: 502, text: 'private-error-page', setCookies: [] });
  });
  await assert.rejects(api.matrixPrice(query), err => err === failure);
  await assert.rejects(api.matrixPrice(query), err => err === failure);
  await assert.rejects(api.matrixPrice(query), MtopError);
  assert.deepEqual(events.map(e => e.code), ['NETWORK_ERROR','NETWORK_ERROR','INVALID_JSON']);
  assert.ok(events.every(e => e.arrived === undefined));
  assert.equal(events[2].status, 502);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('异常格式不透传到复盘，观察器异步失败不会干扰请求', async () => {
  const { client, events } = fixture(async () => response({ private: true }, 'SUCCESS::private-message'),
    async () => { throw new Error('private-observer'); });
  const result = await client.call('unknown.private', '1');
  assert.deepEqual(result.data, { private: true });
  assert.equal(events[0]?.api, 'other');
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('超时保留原异常和单调计时，终态只有一次，失败消息不泄漏', async ctx => {
  const start = Math.ceil(performance.timeOrigin) + 1000;
  let now = start;
  ctx.mock.method(performance, 'now', () => now - performance.timeOrigin);
  ctx.mock.method(Date, 'now', () => start - 89);
  const err = Object.assign(new Error('private-timeout'), { name: 'TimeoutError' });
  const { api, events } = fixture(async () => { now += 1500; throw err; });
  await assert.rejects(api.createOrder(order), reason => reason === err);
  assert.deepEqual(events.map(e => [e.kind, e.code]), [['sending', undefined], ['request', 'TIMEOUT']]);
  assert.deepEqual(events.map(e => [e.sent, e.received]), [[start, undefined], [start, start + 1500]]);
  assert.equal(events[1].elapsedMs, 1500);
  assert.equal(events[1].arrived, undefined);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('畸形错误码、异常支付状态与伪造数值不进入记录', async () => {
  const { api, events } = fixture(async () => response({
    status: 'private-status', payment: 'private-amount', cardId: 'private-card',
  }, 'FAIL_BIZ_private-order::private-ret'));
  await assert.rejects(api.startCardPay(pay), MtopError);
  assert.equal(events[1].code, 'UNKNOWN');
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('库存补采遇到过期令牌只读一次，不能额外重试', async () => {
  let calls = 0;
  const client = new MtopClient({ ...credentials }, {
    retryToken: false,
    transport: async () => {
      calls++;
      return response({}, 'FAIL_SYS_TOKEN_EXPIRED::private-detail');
    },
  });
  await assert.rejects(createApi(client).matrixPrice(query), MtopError);
  assert.equal(calls, 1);
});
