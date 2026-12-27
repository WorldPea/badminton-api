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
