import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function hasCommand(cmd: string): boolean {
  const probe = process.platform === 'win32' ? 'where' : 'which';
  return spawnSync(probe, [cmd], { stdio: 'ignore' }).status === 0;
}

const packSkipReason =
  process.platform === 'win32' && (!hasCommand('bash') || !hasCommand('zip') || !hasCommand('unzip'))
    ? 'Windows 环境缺少 bash/zip/unzip，跳过 pack.sh 集成测试'
    : false;

function writeFile(root: string, rel: string, content: string | Buffer): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function git(cwd: string, args: string[]): void {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(res.status, 0, `git ${args.join(' ')} 失败：${res.stderr}`);
}

function walkRel(root: string): string[] {
  const out: string[] = [];
  function visit(dir: string) {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) visit(full);
      else out.push(rel);
    }
  }
  visit(root);
  return out.sort();
}

function createSyntheticRepo(options: { withSensitiveUntracked?: boolean } = {}): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'badminton-pack-test-'));
  git(repo, ['init']);
  git(repo, ['config', 'user.name', 'Test User']);
  git(repo, ['config', 'user.email', 'test@example.com']);

  writeFile(repo, '.gitignore', fs.readFileSync(path.join(REPO_ROOT, '.gitignore')));
  writeFile(repo, 'package.json', JSON.stringify({
    name: 'badminton-api',
    version: '0.1.0',
    private: true,
    type: 'module',
  }, null, 2) + '\n');
  writeFile(repo, 'README.md', [
    '# 羽毛球订场助手',
    '',
    '![控制台](docs/screenshot.png)',
    '',
    '示例手机号：13800138000',
    '',
  ].join('\n'));

  writeFile(repo, 'src/server.ts', "import { label } from './sub dir/helper with space.ts';\nexport const entry: string = label;\n");
  writeFile(repo, 'src/cli.ts', "export function runCli(arg: string): string { return arg; }\n");
  writeFile(repo, 'src/executionOwner.ts', "export const owner = 'test';\n");
  writeFile(repo, 'src/reviewExecution.ts', "export const review = 'test';\n");
  writeFile(repo, 'src/core/diagnostics.ts', "export const redact = () => '';\n");
  writeFile(repo, 'src/core/runtime.ts', "export const runtime = {};\n");
  writeFile(repo, 'src/modules/badminton/bookingRequest.ts', "export const plan = {};\n");
  writeFile(repo, 'src/shared/money.ts', "export const cents = () => 1;\n");
  writeFile(repo, 'src/util.ts', "export const ok: boolean = true;\n");
  writeFile(repo, 'src/sub dir/helper with space.ts', "export const label: string = 'ready';\n");
  writeFile(repo, 'src/trace/page/index.html', '<!doctype html><title>追踪</title>\n');
  writeFile(repo, 'src/sample.test.ts', "export const testOnly: number = 1;\n");
  writeFile(repo, 'src/registry.snapshot.json', '{}\n');
  writeFile(repo, 'src/sub dir/nested.test.ts', "export const nestedTest: number = 2;\n");
  writeFile(repo, 'src/eval/cli.ts', "export const evalCli: boolean = true;\n");
  writeFile(repo, 'public/index.html', '<!doctype html><title>badminton</title>\n');
  writeFile(repo, 'public/sub/app.js', 'console.log("ok");\n');
  writeFile(repo, 'docs/guide.md', '# Guide\n');
  writeFile(repo, 'docs/screenshot.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  for (const name of [
    'README.md',
    'start-mac.command',
    'import-login-mac.command',
    'start-windows.bat',
    'import-login-windows.bat',
  ]) {
    const src = path.join(REPO_ROOT, 'packaging', name);
    const dst = path.join(repo, 'packaging', name);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    fs.chmodSync(dst, fs.statSync(src).mode);
  }
  const packSrc = path.join(REPO_ROOT, 'scripts', 'pack.sh');
  const packDst = path.join(repo, 'scripts', 'pack.sh');
  fs.mkdirSync(path.dirname(packDst), { recursive: true });
  fs.copyFileSync(packSrc, packDst);
  fs.chmodSync(packDst, 0o755);

  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'init synthetic repo']);

  if (options.withSensitiveUntracked) {
    // 合成假登录态、假手机号、假密钥、handoff、未跟踪文件与私密目录
    writeFile(repo, 'data/credentials.json', JSON.stringify({ xCentreToken: 'fake-token-001', c: 'fake-c' }));
    writeFile(repo, 'data/config.json', JSON.stringify({
      contactMobile: '13912345678',
      serverChanKey: 'SCT1234567890abcdef',
    }));
    writeFile(repo, 'data/tasks.json', JSON.stringify([
      { id: 't-wait', status: 'waiting', logs: [{ at: 1, text: 'created' }] },
      { id: 't-run', status: 'running', logs: [] },
      { id: 't-done', status: 'succeeded', logs: [{ at: 2, text: 'done' }] },
    ], null, 2) + '\n');
    writeFile(repo, 'data/orders.jsonl', '{"orderId":"2026122200000000000001"}\n');
    writeFile(repo, 'data/.DS_Store', 'junk');
    writeFile(repo, 'data/.booking-executor/server-test', 'private-host');
    writeFile(repo, 'data/cache.tmp', 'tmp');
    writeFile(repo, 'data/handoff/inside-data.md', 'secret handoff in data');
    writeFile(repo, 'data/agent.local.json', '{"apiKey":"sk-insideData1234567890"}');
    writeFile(repo, 'data/mcp.local.json', '{"token":"mcp-secret-in-data"}');
    writeFile(repo, 'data/web-account.local.json', '{"username":"test","hash":"test-only"}');
    writeFile(repo, 'data/web-sessions.local.json', '{"entries":[],"signature":"test-only"}');
    writeFile(repo, 'data/notes.local/private.md', 'private note in data');

    writeFile(repo, 'agent.local.json', '{"apiKey":"sk-fakeRootKey1234567890"}');
    writeFile(repo, 'mcp.local.json', '{"servers":{"x":{"token":"fake-mcp"}}}');
    writeFile(repo, 'modules.local.json', '{"modules":{"badminton":true}}');
    writeFile(repo, 'preferences.local.json', '{"courts":["B7"]}');
    writeFile(repo, 'notes.local/secret.md', 'private note');
    writeFile(repo, 'handoff/brief with space.md', 'handoff secret');
    writeFile(repo, 'node_modules/fake-pkg/index.js', 'module.exports = 1;\n');
    writeFile(repo, 'capture.har', '{"log":{}}');
    writeFile(repo, 'debug.log', 'log line\n');
    writeFile(repo, 'dist/stale.zip', 'stale');
    writeFile(repo, 'src/untracked.ts', 'export const leak = "13912345678";\n');
    writeFile(repo, 'src/untracked dir/file with space.ts', 'export const x = "/Users/fake/secret";\n');
    writeFile(repo, 'public/untracked.js', 'console.log("untracked");\n');
    writeFile(repo, 'packaging/untracked.bat', '@echo off\necho secret\n');
  }

  return repo;
}

function runPack(repo: string, args: string[] = []) {
  return spawnSync('bash', ['scripts/pack.sh', ...args], { cwd: repo, encoding: 'utf8' });
}

function unzipToTemp(zipPath: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badminton-unzip-'));
  const res = spawnSync('unzip', ['-q', zipPath, '-d', dir], { encoding: 'utf8' });
  assert.equal(res.status, 0, `unzip 失败：${res.stderr}`);
  return dir;
}

function checkBuildInfo(repo: string, pkgDir: string, dirty: boolean) {
  const revision = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
  const info = JSON.parse(fs.readFileSync(path.join(pkgDir, 'build-info.json'), 'utf8'));
  assert.deepEqual(info, { version: '0.1.0', revision, dirty });
}

test('pack.sh 默认包产物清单、CRLF、执行权限与解压后 node --check', { skip: packSkipReason }, (t) => {
  const repo = createSyntheticRepo({ withSensitiveUntracked: true });
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  const res = runPack(repo);
  assert.equal(res.status, 0, `pack.sh 失败：\nstdout=${res.stdout}\nstderr=${res.stderr}`);

  const zips = fs.readdirSync(path.join(repo, 'dist')).filter((f) => f.startsWith('badminton-api-') && f.endsWith('.zip'));
  assert.equal(zips.length, 1);
  assert.match(zips[0], /^badminton-api-0\.1\.0-[0-9a-f]+-dirty\.zip$/);

  const extracted = unzipToTemp(path.join(repo, 'dist', zips[0]));
  t.after(() => fs.rmSync(extracted, { recursive: true, force: true }));

  const pkgDir = path.join(extracted, 'badminton-api');
  const files = walkRel(pkgDir);
  checkBuildInfo(repo, pkgDir, true);
  assert.deepEqual(files, [
    'MANUAL.md',
    'README.md',
    'build-info.json',
    'import-login-mac.command',
    'import-login-windows.bat',
    'package.json',
    'public/index.html',
    'public/sub/app.js',
    'src/cli.ts',
    'src/core/diagnostics.ts',
    'src/core/runtime.ts',
    'src/executionOwner.ts',
    'src/modules/badminton/bookingRequest.ts',
    'src/reviewExecution.ts',
    'src/server.ts',
    'src/shared/money.ts',
    'src/sub dir/helper with space.ts',
    'src/trace/page/index.html',
    'src/util.ts',
    'start-mac.command',
    'start-windows.bat',
  ]);

  const manual = fs.readFileSync(path.join(pkgDir, 'MANUAL.md'), 'utf8');
  assert.equal(manual.includes('docs/screenshot.png'), false);
  assert.equal(manual.includes('13800138000'), true);

  for (const bat of ['start-windows.bat', 'import-login-windows.bat']) {
    const raw = fs.readFileSync(path.join(pkgDir, bat), 'utf8');
    assert.equal(raw.includes('\r\n'), true, `${bat} 应使用 CRLF`);
    assert.equal(raw.includes('\r\r\n'), false, `${bat} 不应出现双回车`);
    assert.equal(raw.replace(/\r\n/g, '').includes('\n'), false, `${bat} 不应残留裸 LF`);
  }

  for (const cmd of ['start-mac.command', 'import-login-mac.command']) {
    const full = path.join(pkgDir, cmd);
    const mode = fs.statSync(full).mode & 0o777;
    assert.equal(mode & 0o111, 0o111, `${cmd} 解压后应保留可执行权限，实际为 ${mode.toString(8)}`);
    const raw = fs.readFileSync(full, 'utf8');
    assert.equal(raw.includes('\r\n'), false, `${cmd} 应保持 LF`);
  }

  for (const rel of files.filter((f) => f.endsWith('.ts'))) {
    const chk = spawnSync(process.execPath, ['--check', path.join(pkgDir, rel)], { encoding: 'utf8' });
    assert.equal(chk.status, 0, `${rel} node --check 失败：${chk.stderr}`);
  }
});

test('pack.sh 干净仓库不带 -dirty 后缀', { skip: packSkipReason }, (t) => {
  const repo = createSyntheticRepo({ withSensitiveUntracked: false });
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  const res = runPack(repo);
  assert.equal(res.status, 0, res.stderr);
  const zips = fs.readdirSync(path.join(repo, 'dist')).filter((f) => f.endsWith('.zip'));
  assert.equal(zips.length, 1);
  assert.match(zips[0], /^badminton-api-0\.1\.0-[0-9a-f]+\.zip$/);
  const extracted = unzipToTemp(path.join(repo, 'dist', zips[0]));
  t.after(() => fs.rmSync(extracted, { recursive: true, force: true }));
  checkBuildInfo(repo, path.join(extracted, 'badminton-api'), false);
});

test('pack.sh 硬检查拦截含空格路径、新增子目录中的敏感信息与禁止文件', { skip: packSkipReason }, (t) => {
  const leakCases: Array<{ name: string; rel: string; content: string }> = [
    {
      name: '含占位号同行夹带真实手机号且路径含空格',
      rel: 'src/new dir/phone leak.ts',
      content: 'export const a = "13800138000"; export const b = "13912345678";\n',
    },
    {
      name: 'Server酱密钥',
      rel: 'src/new dir/key leak.ts',
      content: 'export const k = "SCT1234567890abcdef";\n',
    },
    {
      name: 'API 密钥',
      rel: 'src/new dir/api key.ts',
      content: 'export const k = "sk-abcdef1234567890xyz";\n',
    },
    {
      name: 'macOS 个人路径',
      rel: 'src/new dir/mac path.ts',
      content: 'export const p = "/Users/alice/badminton";\n',
    },
    {
      name: 'Linux 个人路径',
      rel: 'src/new dir/linux path.ts',
      content: 'export const p = "/home/alice/badminton";\n',
    },
    {
      name: 'Windows 个人路径',
      rel: 'src/new dir/win path.ts',
      content: 'export const p = "C:\\\\Users\\\\alice\\\\badminton";\n',
    },
    {
      name: 'public 子目录里的 HAR 文件（文件名含空格）',
      rel: 'public/sub dir/my capture.har',
      content: '{"log":{}}\n',
    },
    {
      name: 'public 子目录里的日志文件',
      rel: 'public/sub dir/run debug.log',
      content: 'ok\n',
    },
    {
      name: 'public 里的 local 密钥配置',
      rel: 'public/agent.local.json',
      content: '{"ok":true}\n',
    },
    {
      name: 'public 里的 handoff 目录',
      rel: 'public/handoff/note.txt',
      content: 'note\n',
    },
    {
      name: 'public 里的 notes.local 目录',
      rel: 'public/notes.local/note.md',
      content: 'note\n',
    },
  ];

  for (const tc of leakCases) {
    const repo = createSyntheticRepo({ withSensitiveUntracked: false });
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    writeFile(repo, tc.rel, tc.content);
    git(repo, ['add', '-f', tc.rel]);

    const res = runPack(repo);
    assert.notEqual(res.status, 0, `${tc.name} 应被拦截，但打包成功了`);
    assert.equal(fs.existsSync(path.join(repo, 'dist')), false, `${tc.name} 失败后不应生成 dist 产物`);
  }
});

test('pack.sh 入口文件缺失或未跟踪时直接失败且不产出坏包', { skip: packSkipReason }, (t) => {
  for (const missing of ['src/server.ts', 'src/cli.ts', 'src/executionOwner.ts', 'src/reviewExecution.ts',
    'src/core/diagnostics.ts', 'src/core/runtime.ts', 'src/modules/badminton/bookingRequest.ts', 'src/shared/money.ts',
    'public/index.html', 'packaging/start-windows.bat']) {
    const repo = createSyntheticRepo({ withSensitiveUntracked: false });
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    git(repo, ['rm', '-f', missing]);
    const res = runPack(repo);
    assert.notEqual(res.status, 0, `缺少 ${missing} 时应失败`);
    assert.equal(fs.existsSync(path.join(repo, 'dist')), false, `缺少 ${missing} 时不应生成 dist 产物`);
  }

  // 未跟踪的入口文件（从 git 索引移除但磁盘仍存在）也必须失败
  const untrackedRepo = createSyntheticRepo({ withSensitiveUntracked: false });
  t.after(() => fs.rmSync(untrackedRepo, { recursive: true, force: true }));
  git(untrackedRepo, ['rm', '--cached', 'src/server.ts']);
  const res = runPack(untrackedRepo);
  assert.notEqual(res.status, 0, 'src/server.ts 未被 git 跟踪时应失败');
  assert.equal(fs.existsSync(path.join(untrackedRepo, 'dist')), false);
});

test('pack.sh --full 包含 data/docs/测试并取消包内等待任务，同时排除 handoff 与 *.local.json', { skip: packSkipReason }, (t) => {
  const repo = createSyntheticRepo({ withSensitiveUntracked: true });
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const originalTasks = fs.readFileSync(path.join(repo, 'data/tasks.json'), 'utf8');

  const res = runPack(repo, ['--full']);
  assert.equal(res.status, 0, `pack.sh --full 失败：\nstdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.match(res.stdout, /只发给信得过的人/);

  const zips = fs.readdirSync(path.join(repo, 'dist')).filter((f) => f.includes('-full.zip'));
  assert.equal(zips.length, 1);

  const extracted = unzipToTemp(path.join(repo, 'dist', zips[0]));
  t.after(() => fs.rmSync(extracted, { recursive: true, force: true }));

  const pkgDir = path.join(extracted, 'badminton-api');
  const files = walkRel(pkgDir);

  checkBuildInfo(repo, pkgDir, true);
  assert.equal(files.includes('data/credentials.json'), true);
  assert.equal(files.includes('data/config.json'), true);
  assert.equal(files.includes('data/tasks.json'), true);
  assert.ok(!files.some(name => name.includes('.booking-executor')));
  assert.equal(files.includes('docs/guide.md'), true);
  assert.equal(files.includes('docs/screenshot.png'), true);
  assert.equal(files.includes('src/sample.test.ts'), true);
  assert.equal(files.includes('src/sub dir/nested.test.ts'), true);
  assert.equal(files.includes('src/eval/cli.ts'), true);
  for (const rel of ['src/registry.snapshot.json', '.gitignore', 'scripts/pack.sh',
    'packaging/README.md', 'packaging/start-mac.command', 'packaging/import-login-mac.command',
    'packaging/start-windows.bat', 'packaging/import-login-windows.bat']) {
    assert.ok(files.includes(rel), '包内运行测试需要 ' + rel);
  }
  assert.equal(files.includes('packaging/untracked.bat'), false);

  for (const forbidden of files) {
    assert.equal(/(^|\/)(handoff|notes\.local|\.git|node_modules|dist|\.DS_Store)(\/|$)/.test(forbidden), false, `不应含 ${forbidden}`);
    assert.equal(/\.local\.json$/i.test(forbidden), false, `不应含 ${forbidden}`);
    assert.equal(/\.tmp$/i.test(forbidden), false, `不应含 ${forbidden}`);
  }

  // 包内任务已取消，但原仓库 data/tasks.json 未被改动
  const packedTasks = JSON.parse(fs.readFileSync(path.join(pkgDir, 'data/tasks.json'), 'utf8')) as Array<{ id: string; status: string }>;
  assert.equal(packedTasks.find((x) => x.id === 't-wait')?.status, 'cancelled');
  assert.equal(packedTasks.find((x) => x.id === 't-run')?.status, 'cancelled');
  assert.equal(packedTasks.find((x) => x.id === 't-done')?.status, 'succeeded');
  assert.equal(fs.readFileSync(path.join(repo, 'data/tasks.json'), 'utf8'), originalTasks);

  // 即使 docs/ 里误提交了密钥文件，--full 最终硬检查也必须拦截
  writeFile(repo, 'docs/agent.local.json', '{"apiKey":"sk-docSecret1234567890"}');
  git(repo, ['add', '-f', 'docs/agent.local.json']);
  const blocked = runPack(repo, ['--full']);
  assert.notEqual(blocked.status, 0, '--full 应拦截 docs/agent.local.json');
});

test('启动脚本端口检测逻辑正确区分空闲、服务已运行与其他程序占用（本地随机端口）', async (t) => {
  const macScript = fs.readFileSync(path.join(REPO_ROOT, 'packaging/start-mac.command'), 'utf8').replace(/\r\n/g, '\n');
  const winScript = fs.readFileSync(path.join(REPO_ROOT, 'packaging/start-windows.bat'), 'utf8');

  const macMatch = macScript.match(/node -e '\n(const http = require\("http"\);[\s\S]*?)\n' \|\| port_status=\$\?/);
  const winMatch = winScript.match(/node -e "([^"]*\/api\/modules[^"]*)"/);
  assert.ok(macMatch, 'start-mac.command 应包含端口检测脚本');
  assert.ok(winMatch, 'start-windows.bat 应包含端口检测脚本');

  const snippets = [
    { name: 'mac', code: macMatch[1] },
    { name: 'windows', code: winMatch[1] },
  ];

  // 1. 我们的服务：GET /api/modules 返回 200 + { modules: [...] } -> 退出码 10
  const ownServer = http.createServer((req, res) => {
    if (req.url === '/api/modules') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ modules: [{ id: 'badminton', name: '订场' }] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => ownServer.listen(0, '127.0.0.1', resolve));
  t.after(() => ownServer.close());
  const ownPort = (ownServer.address() as net.AddressInfo).port;
  const loginServer = http.createServer((_req, res) => {
    res.writeHead(401, { 'X-Badminton-Login': 'required' }).end();
  });
  await new Promise<void>(resolve => loginServer.listen(0, '127.0.0.1', resolve));
  t.after(() => loginServer.close());
  const loginPort = (loginServer.address() as net.AddressInfo).port;

  // 2. 其他 HTTP 程序：返回 404 或非 JSON -> 退出码 20
  const otherHttp = http.createServer((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('other service');
  });
  await new Promise<void>((resolve) => otherHttp.listen(0, '127.0.0.1', resolve));
  t.after(() => otherHttp.close());
  const otherHttpPort = (otherHttp.address() as net.AddressInfo).port;

  // 3. 其他非 HTTP TCP 程序：发送非 HTTP 字节后断开 -> 退出码 20
  const otherTcp = net.createServer((socket) => {
    socket.end('NOT_HTTP\r\n');
  });
  await new Promise<void>((resolve) => otherTcp.listen(0, '127.0.0.1', resolve));
  t.after(() => otherTcp.close());
  const otherTcpPort = (otherTcp.address() as net.AddressInfo).port;

  // 4. 空闲端口：先占用再立刻释放
  const freeProbe = net.createServer();
  await new Promise<void>((resolve) => freeProbe.listen(0, '127.0.0.1', resolve));
  const freePort = (freeProbe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => freeProbe.close(() => resolve()));

  for (const snippet of snippets) {
    const runProbe = (port: number) =>
      new Promise<number | null>((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', snippet.code.replaceAll('8790', String(port))], { stdio: 'ignore' });
        child.on('error', reject);
        child.on('close', (code) => resolve(code));
      });

    assert.equal(await runProbe(freePort), 0, `${snippet.name}: 空闲端口应返回 0`);
    assert.equal(await runProbe(ownPort), 10, `${snippet.name}: 本服务已运行应返回 10`);
    assert.equal(await runProbe(loginPort), 10, `${snippet.name}: 已启用网页登录时也能识别本服务`);
    assert.equal(await runProbe(otherHttpPort), 20, `${snippet.name}: 其他 HTTP 占用应返回 20`);
    assert.equal(await runProbe(otherTcpPort), 20, `${snippet.name}: 其他 TCP 占用应返回 20`);
  }
});

test('mac .command 脚本在含空格和中文路径下语法、Node 版本检查与端口占用提示正常', { skip: process.platform === 'win32' ? 'Windows 不直接执行 .command 脚本' : false }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'badminton-cmd-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const appDir = path.join(root, '羽毛球 订场 测试');
  const fakeBin = path.join(root, 'fake-bin');
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });

  for (const name of ['start-mac.command', 'import-login-mac.command']) {
    const src = path.join(REPO_ROOT, 'packaging', name);
    const dst = path.join(appDir, name);
    fs.copyFileSync(src, dst);
    fs.chmodSync(dst, 0o755);
    const syntax = spawnSync('bash', ['-n', dst], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, `${name} bash 语法错误：${syntax.stderr}`);
  }

  const logFile = path.join(root, 'calls.log');
  writeFile(fakeBin, 'open', `#!/bin/bash\necho "OPEN:$*" >> ${JSON.stringify(logFile)}\n`);
  writeFile(fakeBin, 'caffeinate', `#!/bin/bash\necho "CAFF:$PWD:$*" >> ${JSON.stringify(logFile)}\nexit 0\n`);
  fs.chmodSync(path.join(fakeBin, 'open'), 0o755);
  fs.chmodSync(path.join(fakeBin, 'caffeinate'), 0o755);
  writeFile(fakeBin, 'curl', '#!/bin/bash\nexit 1\n');
  fs.chmodSync(path.join(fakeBin, 'curl'), 0o755);

  const installFakeNode = (script: string) => {
    const p = path.join(fakeBin, 'node');
    fs.writeFileSync(p, script);
    fs.chmodSync(p, 0o755);
  };

  const runCmd = (scriptName: string) =>
    spawnSync('bash', [path.join(appDir, scriptName)], {
      cwd: root,
      input: '\n',
      env: { ...process.env, PATH: `${fakeBin}:/usr/bin:/bin` },
      encoding: 'utf8',
    });

  // 1. Node 版本过旧：两个 .command 都必须拦截并提示版本
  installFakeNode('#!/bin/bash\nif [ "$1" = "-v" ]; then echo "v20.19.0"; exit 0; fi\nexit 1\n');
  for (const name of ['start-mac.command', 'import-login-mac.command']) {
    const res = runCmd(name);
    assert.equal(res.status, 1, `${name} 旧版 Node 应退出 1`);
    assert.match(res.stdout, /Node\.js 版本太旧（当前 v20\.19\.0）/);
  }

  // 2. 端口被其他程序占用（端口探测返回 20）
  installFakeNode([
    '#!/bin/bash',
    'if [ "$1" = "-e" ] && [[ "$2" == *"process.versions.node"* ]]; then exit 0; fi',
    'if [ "$1" = "-e" ] && [[ "$2" == *"/api/modules"* ]]; then exit 20; fi',
    'exit 99',
  ].join('\n') + '\n');
  const busy = runCmd('start-mac.command');
  assert.equal(busy.status, 1);
  assert.match(busy.stdout, /端口 8790 已被其他程序占用/);

  // 3. 服务已在运行（端口探测返回 10）：直接 open，不启动新服务
  installFakeNode([
    '#!/bin/bash',
    'if [ "$1" = "-e" ] && [[ "$2" == *"process.versions.node"* ]]; then exit 0; fi',
    'if [ "$1" = "-e" ] && [[ "$2" == *"/api/modules"* ]]; then exit 10; fi',
    'exit 99',
  ].join('\n') + '\n');
  const running = runCmd('start-mac.command');
  assert.equal(running.status, 0);
  assert.match(running.stdout, /订场服务已经在运行/);
  assert.match(fs.readFileSync(logFile, 'utf8'), /OPEN:http:\/\/127\.0\.0\.1:8790/);

  // 4. 空闲端口正常启动 & 导入脚本在含空格中文目录里正确切换工作目录
  fs.writeFileSync(logFile, '');
  installFakeNode([
    '#!/bin/bash',
    'if [ "$1" = "-e" ] && [[ "$2" == *"process.versions.node"* ]]; then exit 0; fi',
    'if [ "$1" = "-e" ] && [[ "$2" == *"/api/modules"* ]]; then exit 0; fi',
    `echo "NODE:$PWD:$*" >> ${JSON.stringify(logFile)}`,
    'exit 0',
  ].join('\n') + '\n');

  const started = runCmd('start-mac.command');
  assert.equal(started.status, 0, started.stderr);
  assert.match(fs.readFileSync(logFile, 'utf8'), /CAFF:.*羽毛球 订场 测试:-i node src\/server\.ts/);

  const imported = runCmd('import-login-mac.command');
  assert.equal(imported.status, 0, imported.stderr);
  assert.match(fs.readFileSync(logFile, 'utf8'), /NODE:.*羽毛球 订场 测试:src\/cli\.ts token --proxy/);
});

test('Windows .bat 脚本静态核查：UTF-8、含空格中文路径保护、Node 版本检查与端口占用提示', () => {
  const startBat = fs.readFileSync(path.join(REPO_ROOT, 'packaging/start-windows.bat'), 'utf8');
  const importBat = fs.readFileSync(path.join(REPO_ROOT, 'packaging/import-login-windows.bat'), 'utf8');

  for (const [name, content] of [['start-windows.bat', startBat], ['import-login-windows.bat', importBat]] as const) {
    assert.match(content, /chcp 65001 >nul/, `${name} 应切到 UTF-8`);
    assert.match(content, /pushd "%~dp0"/, `${name} 应使用带引号的 %~dp0 保护含空格/中文路径`);
    assert.match(content, /a>22\|\|\(a===22&&b>=18\)/, `${name} 应检查 Node.js >= 22.18`);
    assert.match(content, /:oldnode/, `${name} 应包含旧版 Node 提示分支`);
  }

  assert.match(startBat, /if errorlevel 20 goto portbusy/);
  assert.match(startBat, /端口 8790 已被其他程序占用/);
  assert.match(importBat, /if not "%~1"=="" set "HAR_FILE=%~f1"/);
  assert.match(importBat, /node src\/cli\.ts token --from-har "%HAR_FILE%"/);
});

if (process.platform === 'win32') test('Windows .bat 在中文空格路径调用正确入口，端口冲突时停止', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'court-bat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, '羽毛球 订场 测试');
  for (const name of ['start-windows.bat', 'import-login-windows.bat']) {
    const text = fs.readFileSync(path.join(REPO_ROOT, 'packaging', name), 'utf8');
    writeFile(app, name, text.replace(/\r?\n/g, '\r\n'));
  }
  // 由 cmd.exe 实际运行启动器。端口探测和两个入口均在临时目录模拟。
  writeFile(app, 'probe.cjs', 'require("node:http").get = () => process.exit(Number(process.env.PROBE_EXIT));');
  const log = 'require("node:fs").writeFileSync("argv.json", JSON.stringify(process.argv.slice(1)));';
  writeFile(app, 'src/server.ts', log);
  writeFile(app, 'src/cli.ts', log);
  const har = path.join(root, '模拟 登录.har');
  writeFile(root, path.basename(har), '{}');
  const run = (entry: string, probe: number) => {
    writeFile(root, 'run.cmd', `@echo off\r\ncall "%APP_DIR%\\${entry}" "%HAR_FILE%"\r\nexit /b %errorlevel%\r\n`);
    const result = spawnSync('cmd.exe', ['/d', '/c', 'run.cmd'], {
      cwd: root, input: '\r\n', timeout: 10000, encoding: 'utf8',
      env: { ...process.env, CI: '1', APP_DIR: app, HAR_FILE: har, PROBE_EXIT: String(probe), NODE_OPTIONS: '--require=./probe.cjs' },
    });
    assert.equal(result.status, probe === 20 ? 1 : 0, result.stderr);
  };
  const argv = path.join(app, 'argv.json');
  run('start-windows.bat', 20);
  assert.equal(fs.existsSync(argv), false);
  run('start-windows.bat', 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(argv, 'utf8')), [path.join(app, 'src/server.ts')]);
  run('import-login-windows.bat', 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(argv, 'utf8')), [path.join(app, 'src/cli.ts'), 'token', '--from-har', har]);
});
