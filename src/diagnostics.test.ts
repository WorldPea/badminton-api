import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { orderTail, redact } from './core/diagnostics.ts';
import { readRuntime, runtime, runtimeLabel } from './core/runtime.ts';
import { startTrace } from './core/trace.ts';
import { notify, log } from './util.ts';

test('运行版本固定在启动时，分发包只采信匹配的版本和合法提交号', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'court-build-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const save = (file: string, data: object) => fs.writeFileSync(path.join(root, file), JSON.stringify(data));
  save('package.json', { version: '0.1.0' });
  assert.equal(readRuntime(root).source, 'unknown');
  const build = { version: '0.1.0', revision: 'f12ab34', dirty: true, node: 'private-node', extra: 'private-data' };
  save('build-info.json', build);
  const info = readRuntime(root);
  assert.equal(info.node, process.version);
  assert.match(runtimeLabel(info), /分发包 0.1.0.*f12ab34.*未提交/);
  assert.doesNotMatch(JSON.stringify(info), /private/);
  for (const patch of [{ revision: 'private-info' }, { version: '3.0.0' }, { dirty: 'false' }]) {
    save('build-info.json', { ...build, ...patch });
    assert.equal(readRuntime(root).source, 'unknown');
  }
  assert.ok(Object.isFrozen(runtime));
});

test('任务日志、控制台和两种通知不带订单原号、手机号、密钥或登录态', t => {
  const output: string[] = [];
  t.mock.method(console, 'log', (text: string) => output.push(text));
  const raw = '场地 B7，建单 mock-order-9001，金额 ¥250，138 0000 0000，' +
    'x-centre-token=private-key apiKey: private-model Bearer private-auth\nCookie: private-cookie; c=private-c';
  log(raw);
  notify('订单 mock-order-9001', raw, {
    platform: 'darwin',
    execFileSync: ((_: string, args: string[]) => output.push(...args)) as unknown as typeof import('node:child_process').execFileSync,
    push: (title, text) => output.push(title, text),
  });
  assert.doesNotMatch(output.join(' '), /mock-order|private|138 0000/);
  assert.match(output.join(' '), /场地 B7.*9001.*¥250/);
  assert.equal(orderTail('o-1'), '***');
  assert.equal(orderTail(10009001), '…9001');
  assert.doesNotMatch(redact('alty_sso_token:private-1 ssoToken=private-2 altySsoToken="private-3"'), /private/);
  assert.doesNotMatch(redact('请求 https://example.invalid/path?data=private&c=private 失败'), /private/);
  assert.doesNotMatch(redact('{"orderId":"secret-id","mobile":"13800000000","sign":"secret-sign"}'), /secret|13800000000/);
});

test('追踪接收器只接收约定字段，额外参数和冒充工具名的密钥不进入追踪', () => {
  const events: unknown[] = [];
  const start = startTrace(row => events.push(row));
  const extra = { type: 'model' as const, round: 1, outcome: 'ok' as const, tool: 'sk-private-secret',
    args: { orderId: 'secret-order' }, usage: { inputTokens: 4, credential: 'private-token' } };
  start()(extra);
  assert.doesNotMatch(JSON.stringify(events), /private|secret|credential|orderId/);
  assert.match(JSON.stringify(events), /inputTokens/);
});
