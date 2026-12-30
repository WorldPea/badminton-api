import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { yuanToCents } from './shared/money.ts';

async function fixture(t: TestContext): Promise<typeof import('./config.ts')> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'booking-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'src/config.ts');
  fs.mkdirSync(path.dirname(file));
  fs.copyFileSync(new URL('./config.ts', import.meta.url), file);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  return import(pathToFileURL(file).href);
}

test('金额必须是正数且精确到分，整单上限包含边界', () => {
  assert.equal(yuanToCents(500, 50000), 50000);
  assert.equal(yuanToCents(0.29, 50000), 29);
  for (const value of [500.01, 499.999, 0, -1, NaN, Infinity, '500', [500], null]) {
    assert.throws(() => yuanToCents(value, 50000), /金额/);
  }
});

test('配置缺省项沿用默认，合法扩展字段和开售秒数往返不变', async t => {
  const { loadConfig, saveConfig, CONFIG_PATH, DEFAULT_CONFIG } = await fixture(t);
  assert.deepEqual(loadConfig(), DEFAULT_CONFIG);
  const partial = { release: { time: '07:00:35', custom: 1 }, plan: { custom: true }, history: ['old'] };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(partial));
  const loaded = loadConfig();
  assert.deepEqual(loaded, { ...DEFAULT_CONFIG, ...partial,
    plan: { ...DEFAULT_CONFIG.plan, ...partial.plan }, release: { ...DEFAULT_CONFIG.release, ...partial.release } });
  saveConfig(loaded);
  assert.deepEqual(loadConfig(), loaded);
  const previous = JSON.stringify({ release: { time: '07:15' } });
  fs.writeFileSync(CONFIG_PATH, previous);
  assert.equal(loadConfig().release.time, '07:15:00');
  assert.equal(fs.readFileSync(CONFIG_PATH, 'utf8'), previous, '兼容旧格式只在内存补秒');
});

test('损坏的登录文件不会把原文带进报错', async t => {
  const { loadConfig, loadCredentials, CREDENTIALS_PATH } = await fixture(t);
  loadConfig();
  fs.writeFileSync(CREDENTIALS_PATH, '{"xCentreToken":private-value');
  assert.throws(loadCredentials, error => error instanceof Error && !error.message.includes('private'));
});

const originalLogin = {
  xCentreToken: 'session-a', c: 'gateway-a', altySsoToken: '',
  source: 'har@2026-12-20T18:00:00.000Z', updatedAt: '2026-12-21T03:00:00+08:00',
};

test('预警按首次观察时间算满六天，时间未知不猜测过期', async t => {
  const c = await fixture(t);
  const now = Date.parse('2026-12-27T02:00:00+08:00');
  assert.equal(c.LOGIN_WARNING_MINUTES, 8640);
  assert.equal(c.loginAgeMinutes(originalLogin, now - 1), 8639);
  assert.equal(c.loginAgeMinutes(originalLogin, now), 8640);
  assert.equal(c.loginAgeMinutes({ ...originalLogin, source: 'har@unknown' }, now), 8580);
  assert.equal(c.loginAgeMinutes({ ...originalLogin, source: undefined, updatedAt: 'invalid' }, now), null);
  assert.equal(c.loginAgeMinutes({ ...originalLogin, ...JSON.parse('{"source":42}') }, now), 8580);
  assert.equal(c.loginAgeMinutes({ ...originalLogin, ...JSON.parse('{"source":true,"updatedAt":[]}') }, now), null);
});

test('网关回包在导入之后才到，不能恢复旧登录或回退新网关令牌', async t => {
  const c = await fixture(t);
  c.saveCredentials(originalLogin);
  const stale = c.loadCredentials()!;
  const late = c.renewGateway(stale);
  const fresh = { ...originalLogin, xCentreToken: 'session-b', accountKey: 'same' };
  c.saveCredentials(fresh);
  // MtopClient 在调用 onRenew 前已经更新了内存里的 c。
  stale.c = 'late';
  late(stale.c);
  assert.deepEqual(c.loadCredentials(), fresh);
  const second = c.renewGateway(c.loadCredentials()!);
  const current = c.renewGateway(c.loadCredentials()!);
  current('c2');
  current('c3');
  second('late');
  assert.deepEqual(c.loadCredentials(), { ...fresh, c: 'c3' });
});

test('补记原账号保留最新网关信息，拒绝其他会话和其他账号', async t => {
  const c = await fixture(t);
  c.saveCredentials(originalLogin);
  const pending = c.loadCredentials()!;
  c.renewGateway(c.loadCredentials()!)('c2');
  assert.ok(c.bindLoginAccount(pending, 'same'));
  assert.ok(c.bindLoginAccount(pending, 'same'));
  assert.equal(c.bindLoginAccount({ ...pending, xCentreToken: 'changed' }, 'same'), false);
  assert.equal(c.bindLoginAccount(pending, 'another'), false);
  assert.deepEqual(c.loadCredentials(), { ...originalLogin, c: 'c2', accountKey: 'same' });
});

test('登录凭据独占写入，竞争或替换失败时原文件完整可读', async t => {
  const c = await fixture(t);
  c.saveCredentials(originalLogin);
  const renew = c.renewGateway(c.loadCredentials()!);
  const rename = fs.renameSync;
  let tested = false;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (!tested) {
      tested = true;
      assert.deepEqual(c.loadCredentials(), originalLogin);
      renew('late');
      assert.deepEqual(c.loadCredentials(), originalLogin);
    }
    return rename(from, to);
  });
  const fresh = { ...originalLogin, xCentreToken: 'session-b' };
  c.saveCredentials(fresh);
  assert.ok(tested);
  assert.deepEqual(c.loadCredentials(), fresh);
  if (process.platform !== 'win32') assert.equal(fs.statSync(c.CREDENTIALS_PATH).mode & 0o777, 0o600);
  t.mock.method(fs, 'renameSync', () => { throw new Error('模拟替换失败'); });
  assert.throws(() => c.saveCredentials(originalLogin));
  assert.deepEqual(c.loadCredentials(), fresh);
  assert.deepEqual(fs.readdirSync(c.DATA_DIR), ['credentials.json']);
});

test('读写配置共用同样的校验，非法更新不能覆盖有效文件', async t => {
  const { loadConfig, saveConfig, CONFIG_PATH } = await fixture(t);
  const config = loadConfig();
  const original = fs.readFileSync(CONFIG_PATH, 'utf8');
  const invalid = [
    { stadiumId: 0 }, { propertyValueId: '2' }, { maxPrice: 0 }, { maxPrice: 500.01 }, { maxPrice: '500' },
    { cardPay: 'true' }, { snipeMarginMs: 1001 }, { pollIntervalMs: -1 }, { contactMobile: 'private-invalid' },
    { plan: [] }, { release: null },
    ...[{ courtsNeeded: '1' }, { courts: ['B7', 'B7'] }, { courts: ['B7'], courtsNeeded: 2 },
      { windows: [] }, { windows: [['14:00', '12:00']] }, { windows: [['14:00', '16:00'], ['14:00', '16:00']] }]
      .map(plan => ({ plan: { ...config.plan, ...plan } })),
    ...[{ time: '24:00:00' }, { daysBefore: 1.5 }, { daysBefore: 15 }, { tzOffset: '+14:01' }]
      .map(release => ({ release: { ...config.release, ...release } })),
  ];
  for (const patch of invalid) {
    const next = { ...config, ...patch } as typeof config;
    assert.throws(() => saveConfig(next), Error);
    assert.equal(fs.readFileSync(CONFIG_PATH, 'utf8'), original);
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(next));
    assert.throws(loadConfig, Error);
    fs.writeFileSync(CONFIG_PATH, original);
  }
  fs.writeFileSync(CONFIG_PATH, '{"private-secret":');
  assert.throws(loadConfig, error => error instanceof Error && !error.message.includes('private-secret'));
});

test('配置文件替换失败时保留原文件，临时文件不残留', async t => {
  const { loadConfig, saveConfig, CONFIG_PATH, DATA_DIR } = await fixture(t);
  const config = loadConfig();
  t.mock.method(fs, 'renameSync', () => { throw new Error('模拟替换失败'); });
  assert.throws(() => saveConfig({ ...config, maxPrice: 12345 }), /模拟替换失败/);
  assert.deepEqual(loadConfig(), config);
  assert.deepEqual(fs.readdirSync(DATA_DIR), [path.basename(CONFIG_PATH)]);
});
