import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

const first = {
  xCentreToken: 'private-session', c: 'old_1', altySsoToken: 'private-sso', accountKey: 'private-account',
  source: 'har@2026-12-01T10:00:00Z', updatedAt: '2026-12-07T09:45:00Z',
};

// 直接调用临时副本的只读路由，不启动服务或调度。只在网络边界替换网关响应。
async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'login-state-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, 'src');
  fs.cpSync(import.meta.dirname, src, { recursive: true, filter: f => !f.endsWith('.test.ts') });
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  const load = (file: string) => import(pathToFileURL(path.join(src, file)).href);
  const config = await load('config.ts') as typeof import('./config.ts');
  const { mtopPool } = await load('transport.ts') as typeof import('./transport.ts');
  const { createBadmintonModule } = await load('modules/badminton/index.ts') as typeof import('./modules/badminton/index.ts');
  config.saveCredentials(first);
  const route = createBadmintonModule().routes!['GET /api/state'];
  const deferred = Promise.withResolvers<void>();
  let detailCalls = 0;
  t.mock.method(globalThis, 'fetch', () => assert.fail('测试禁止联网'));
  t.mock.method(mtopPool, 'request', async (url: string) => {
    const detail = url.includes('front.get.stadium.detail');
    assert.ok(detail || url.includes('reserve.querydailysummary'));
    if (detail && ++detailCalls === 1) {
      await deferred.promise;
      return { status: 200, text: JSON.stringify({ ret: ['FAIL_SYS_TOKEN_EXPIRED'], c: 'renewed_2' }), setCookies: [] };
    }
    const data = detail ? { name: '测试馆' } : { result: [] };
    return { status: 200, text: JSON.stringify({ ret: ['SUCCESS'], data }), setCookies: [] };
  });
  const pending = route({}, new URL('http://localhost/api/state'));
  assert.equal(detailCalls, 1);
  return { config, async finish() { deferred.resolve(); return await pending as { credentials: unknown }; } };
}

test('首页查询收到旧网关续期响应时，保留查询期间导入的新登录态', async t => {
  const { config, finish } = await fixture(t);
  const next = { ...first, xCentreToken: 'private-new', c: 'new_3', updatedAt: '2026-12-07T10:00:00Z' };
  config.saveCredentials(next);
  await finish();
  assert.deepEqual(config.loadCredentials(), next);
});

test('首页查询正常续期只更新网关令牌，预警按原观察时间算，页面不暴露账号标识', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-07T10:00:00Z') });
  const { config, finish } = await fixture(t);
  const state = await finish();
  assert.deepEqual(config.loadCredentials(), { ...first, c: 'renewed_2' });
  assert.deepEqual(state.credentials, {
    source: first.source, updatedAt: first.updatedAt, ageMinutes: 8640, estimateMinutes: 8640,
  });
  assert.doesNotMatch(JSON.stringify(state), /private-|renewed_2/);
});
