import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApi, type Api } from './api.ts';
import { MtopClient, MtopError } from './mtop.ts';

function expiredOnce() {
  const sends: string[] = [];
  const mtop = new MtopClient({ c: 'old_1', xCentreToken: '', altySsoToken: '' }, {
    transport: async (url) => {
      sends.push(new URL(url).searchParams.get('c')!);
      const response = sends.length === 1
        ? { ret: ['FAIL_SYS_TOKEN_EXPIRED'], c: 'new_2' }
        : { ret: ['SUCCESS'], data: { records: [] } };
      return { status: 200, text: JSON.stringify(response), setCookies: [] };
    },
  });
  return { sends, api: createApi(mtop) };
}

const query = { stadiumId: 1, propertyValueId: 2, date: '2026-12-19' };
const mutations: Record<string, (api: Api) => Promise<unknown>> = {
  建单: (api) => api.createOrder({ data: {}, sign: '' }),
  扣卡: (api) => api.startCardPay({ orderId: 'o', franchiseCompanyId: 1, selectedDiscountItems: [], cardId: 'a' }),
  退单: (api) => api.startRefund({ orderId: 'o', subOrderIds: ['s'] }),
  关单: (api) => api.closeOrder('o'),
};

for (const [action, mutate] of Object.entries(mutations)) {
  test(`${action}遇到网关续期不得重发，后续独立查询使用新令牌`, async () => {
    const { api, sends } = expiredOnce();
    await assert.rejects(mutate(api), MtopError);
    assert.deepEqual(sends, ['old_1']);
    await api.matrixPrice(query);
    assert.deepEqual(sends, ['old_1', 'new_2']);
  });
}

test('只读查询遇到网关续期可自动重试一次', async () => {
  const { api, sends } = expiredOnce();
  assert.deepEqual((await api.matrixPrice(query)).records, []);
  assert.deepEqual(sends, ['old_1', 'new_2']);
});

test('同一个客户端并行查询，较迟返回的旧请求沿用已刷新的网关令牌', async () => {
  const delayed = Promise.withResolvers<void>();
  const renewed: string[] = [];
  const mtop = new MtopClient({ c: 'old_1', xCentreToken: '', altySsoToken: '' }, {
    onRenew: c => renewed.push(c),
    transport: async url => {
      const u = new URL(url);
      if (u.searchParams.get('c') === 'old_1') {
        const first = u.searchParams.get('api')!.endsWith('detail');
        if (first) await delayed.promise;
        return { status: 200, text: JSON.stringify({ ret: ['FAIL_SYS_TOKEN_EXPIRED'], c: first ? 'late' : 'fresh' }), setCookies: [] };
      }
      return { status: 200, text: JSON.stringify({ ret: ['SUCCESS'], data: {} }), setCookies: [] };
    },
  });
  const api = createApi(mtop);
  const first = api.stadiumDetail(1);
  await api.dailySummary(1);
  delayed.resolve();
  await first;
  assert.deepEqual(renewed, ['fresh']);
  assert.equal(mtop.credentials.c, 'fresh');
});
