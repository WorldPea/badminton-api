import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const unpacked = !fs.existsSync(path.join(root, 'scripts/deploy.sh')) && fs.existsSync(path.join(root, 'build-info.json'));
const skip = process.platform === 'win32' || unpacked;
const head = 'a'.repeat(40);
const other = head.slice(0, 39) + 'b';
const success = {
  path: '.github/workflows/ci.yml', head_branch: 'main', head_sha: head,
  event: 'push', status: 'completed', conclusion: 'success',
};

// 只在临时目录跑部署入口。GitHub、测试、打包和 EGO 全部用本地替身。
function deploy(t: TestContext, env: Record<string, string> = {}, args: string[] = []) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-github-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const write = (name: string, content: string) => fs.writeFileSync(path.join(cwd, name), content, { mode: 0o755 });
  fs.mkdirSync(path.join(cwd, 'scripts'));
  for (const file of ['scripts/deploy.sh', 'scripts/check-deploy-github.mjs']) {
    fs.copyFileSync(path.join(root, file), path.join(cwd, file));
  }
  write('deploy.local.json', '{}');
  write('package.json', '{"version":"0.1.0"}');
  write('scripts/pack.sh', 'touch packed');
  write('scripts/verify-package.mjs', '');
  write('git', `#!/bin/sh
case "$*" in
  status*) ;;
  "rev-parse --short "*) echo ${head.slice(0, 7)} ;;
  rev-parse*) echo ${head} ;;
  *) exit 1 ;;
esac`);
  write('gh', `#!/bin/sh
echo gh >> events
case "$*" in
  "api --hostname github.com repos/WorldPea/badminton-api/branches/main")
    if test -f packed && test -n "$AFTER"; then MAIN="$AFTER"; fi
    printf '{"commit":{"sha":"%s"}}' "$MAIN" ;;
  "api --hostname github.com repos/WorldPea/badminton-api/actions/workflows/ci.yml/runs?branch=main&head_sha=${head}&per_page=1")
    if test "$ERROR" = yes; then echo private-error >&2; exit 1; fi
    if test -f packed && test -n "$CI_AFTER"; then CI_RESPONSE="$CI_AFTER"; fi
    printf '%s' "$CI_RESPONSE" ;;
  *) exit 1 ;;
esac`);
  write('npm', '#!/bin/sh\necho npm >> events');
  write('ego-browser', `#!/bin/sh
echo ego >> events
if test "$1" = nodejs; then cat >/dev/null; echo 'BADMINTON OK offline'; fi`);
  const result = spawnSync('bash', ['scripts/deploy.sh', ...args], {
    cwd, encoding: 'utf8', timeout: 10000,
    env: {
      HOME: cwd, PATH: `${cwd}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      MAIN: head, CI_RESPONSE: JSON.stringify({ workflow_runs: [success] }), ...env,
    },
  });
  if (result.error) throw result.error;
  const events = path.join(cwd, 'events');
  return { ...result, events: fs.existsSync(events) ? fs.readFileSync(events, 'utf8') : '' };
}

test('部署比较完整提交号，即使短号相同也不能发布不同版本', { skip }, t => {
  const result = deploy(t, { MAIN: other });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /main/);
  assert.doesNotMatch(result.events, /npm|ego/);
});

test('只认可当前 main 提交对应的最新 CI，不能拿旧成功记录放行', { skip }, t => {
  for (const change of [
    { status: 'in_progress', conclusion: null }, { conclusion: 'failure' }, { conclusion: 'cancelled' },
    { head_sha: other }, { head_branch: 'other' }, { event: 'pull_request' }, { path: '.github/workflows/other.yml' },
  ]) {
    const result = deploy(t, { CI_RESPONSE: JSON.stringify({ workflow_runs: [{ ...success, ...change }, success] }) });
    assert.equal(result.status, 1, JSON.stringify(change));
    assert.doesNotMatch(result.events, /npm|ego/);
  }
});

test('CI 缺失、查询报错或返回内容异常都要停止，不能透传错误原文', { skip }, t => {
  for (const response of ['{"workflow_runs":[]}', 'not-json', '']) {
    const result = deploy(t, { CI_RESPONSE: response, ERROR: response ? 'no' : 'yes' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /CI/);
    assert.doesNotMatch(result.stderr, /private-error/);
    assert.doesNotMatch(result.events, /npm|ego/);
  }
});

test('打包期间 main 发生变化或 CI 重新排队，阻止连接云端', { skip }, t => {
  const queued = { ...success, status: 'queued', conclusion: null };
  const changes: Record<string, string>[] = [
    { AFTER: other }, { CI_AFTER: JSON.stringify({ workflow_runs: [queued] }) },
  ];
  for (const change of changes) {
    const result = deploy(t, change);
    assert.equal(result.status, 1);
    assert.match(result.events, /npm/);
    assert.doesNotMatch(result.events, /ego/);
  }
});

test('CI 成功才继续部署，只读检查不依赖 GitHub', { skip }, t => {
  for (const event of ['push', 'workflow_dispatch']) {
    const result = deploy(t, { CI_RESPONSE: JSON.stringify({ workflow_runs: [{ ...success, event }] }) });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.events, /gh\ngh\nnpm\nnpm\ngh\ngh\nego/);
  }
  const check = deploy(t, { ERROR: 'yes' }, ['--check']);
  assert.equal(check.status, 0, check.stderr);
  assert.doesNotMatch(check.events, /gh|npm/);
});
