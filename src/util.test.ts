import assert from 'node:assert/strict';
import { spawnSync, type execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { beep, defaultWatchUntil, notify, watchAnchorMs, watchCutoffBeforeStartMs } from './util.ts';

test('没有 afplay 的系统（如 Windows）上提示音不会让进程崩溃', () => {
  const util = pathToFileURL(path.join(import.meta.dirname, 'util.ts')).href;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { beep } from ${JSON.stringify(util)}; beep(); setTimeout(() => {}, 300);`],
  { env: { ...process.env, PATH: '' }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});

test('提示音在 Windows 和 Linux 上不调用 afplay 且不崩溃', () => {
  let called = 0;
  const fakeSpawn = () => {
    called++;
    return Object.assign(new EventEmitter(), { unref() {} });
  };
  beep({ platform: 'win32', spawn: fakeSpawn });
  beep({ platform: 'linux', spawn: fakeSpawn });
  assert.equal(called, 0);
});

test('提示音在 macOS 缺少播放器、异步报错或同步抛错时均不崩溃且不真实发声', () => {
  const calls: Array<{ cmd: string; args: readonly string[] }> = [];
  let unrefCalled = 0;
  beep({
    platform: 'darwin',
    spawn(cmd, args) {
      calls.push({ cmd, args });
      const emitter = new EventEmitter();
      queueMicrotask(() => emitter.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })));
      return Object.assign(emitter, { unref() { unrefCalled++; } });
    },
  });
  assert.deepEqual(calls, [{ cmd: 'afplay', args: ['/System/Library/Sounds/Glass.aiff'] }]);
  assert.equal(unrefCalled, 1);

  assert.doesNotThrow(() => {
    beep({
      platform: 'darwin',
      spawn() {
        throw new Error('spawn EAGAIN');
      },
    });
  });

  // 即使在非 macOS 宿主上，也通过假 PATH 强制验证 darwin 分支真实 spawn 找不到 afplay 不崩溃
  const util = pathToFileURL(path.join(import.meta.dirname, 'util.ts')).href;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { beep } from ${JSON.stringify(util)}; beep({ platform: 'darwin' }); setTimeout(() => {}, 200);`],
  { env: { ...process.env, PATH: '' }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});

test('桌面通知在 Windows 和 Linux 上不调用 osascript，仍触发附加推送', () => {
  let execCalled = 0;
  const pushed: Array<[string, string]> = [];
  const fakeExec = (() => {
    execCalled++;
    return '';
  }) as unknown as typeof execFileSync;

  notify('标题', '正文', { platform: 'win32', execFileSync: fakeExec, push: (t, b) => pushed.push([t, b]) });
  notify('标题2', '正文2', { platform: 'linux', execFileSync: fakeExec, push: (t, b) => pushed.push([t, b]) });

  assert.equal(execCalled, 0);
  assert.deepEqual(pushed, [['标题', '正文'], ['标题2', '正文2']]);
});

test('桌面通知在 macOS 缺少 osascript 或报错时不崩溃，并正确转义引号与换行', () => {
  const seen: Array<{ file: string; args: readonly string[] | undefined; timeout: number | undefined }> = [];
  const pushed: Array<[string, string]> = [];
  const fakeExec = ((file: string, args?: readonly string[], opts?: { timeout?: number }) => {
    seen.push({ file, args, timeout: opts?.timeout });
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }) as unknown as typeof execFileSync;

  assert.doesNotThrow(() => {
    notify('抢场"成功"', 'B7 10:00\n已建单\\待付款', {
      platform: 'darwin',
      execFileSync: fakeExec,
      push: (t, b) => pushed.push([t, b]),
    });
  });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].file, 'osascript');
  assert.equal(seen[0].timeout, 5_000);
  assert.equal(
    seen[0].args?.[1],
    'display notification "B7 10:00\\n已建单\\\\待付款" with title "抢场\\"成功\\"" sound name "Glass"',
  );
  assert.deepEqual(pushed, [['抢场"成功"', 'B7 10:00\n已建单\\待付款']]);

  // 用空 PATH 在子进程验证真实 execFileSync('osascript') 缺失时不崩溃、不弹真实通知、不写 data/
  const util = pathToFileURL(path.join(import.meta.dirname, 'util.ts')).href;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { notify } from ${JSON.stringify(util)}; notify('测试', '正文', { platform: 'darwin', push: () => {} });`],
  { env: { ...process.env, PATH: '' }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});

const H = 3600_000;
const M = 60_000;
const at = (s: string) => Date.parse(`${s}:00+08:00`);

test('watchCutoffBeforeStartMs：工作日在全额退款线前留 10 分钟，周六日不留', () => {
  assert.equal(watchCutoffBeforeStartMs('2026-12-17'), 24 * H + 10 * M); // 周四
  assert.equal(watchCutoffBeforeStartMs('2026-12-18'), 24 * H + 10 * M); // 周五
  assert.equal(watchCutoffBeforeStartMs('2026-12-12'), 24 * H); // 周六
  assert.equal(watchCutoffBeforeStartMs('2026-12-13'), 24 * H); // 周日
});

test('watchAnchorMs：周六日取时段最后 1 小时的开场，工作日取时段开场', () => {
  assert.equal(watchAnchorMs(at('2026-12-12T10:00'), at('2026-12-12T12:00'), true), at('2026-12-12T11:00'));
  assert.equal(watchAnchorMs(at('2026-12-12T10:00'), at('2026-12-12T11:00'), true), at('2026-12-12T10:00'));
  assert.equal(watchAnchorMs(at('2026-12-17T20:00'), at('2026-12-17T22:00'), false), at('2026-12-17T20:00'));
});

test('defaultWatchUntil：离截止线还早就停在截止线', () => {
  // 周六 10–12：盯到前一天 11:00（最后 1 小时的全额退款线）
  const sat = at('2026-12-12T10:00');
  const anchor = watchAnchorMs(sat, at('2026-12-12T12:00'), true);
  assert.equal(defaultWatchUntil(anchor, watchCutoffBeforeStartMs('2026-12-12'), sat, at('2026-12-10T09:00')), at('2026-12-11T11:00'));
  // 周四 20–22：盯到前一天 19:50
  const thu = at('2026-12-17T20:00');
  assert.equal(defaultWatchUntil(thu, watchCutoffBeforeStartMs('2026-12-17'), thu, at('2026-12-16T09:00')), at('2026-12-16T19:50'));
});

test('defaultWatchUntil：已过截止线，盯到开场', () => {
  const thu = at('2026-12-17T20:00');
  assert.equal(defaultWatchUntil(thu, watchCutoffBeforeStartMs('2026-12-17'), thu, at('2026-12-16T19:55')), thu);
});
