import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// 只检查从当前仓库构建的默认包。解压前先排除数据、私有配置和意外路径。
assert.equal(process.argv.length, 3, '请指定一个默认分发包');
const zip = path.resolve(process.argv[2]);
const root = path.dirname(import.meta.dirname);
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const revision = git('rev-parse', '--short', 'HEAD').trim();
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const dirty = Boolean(git('status', '--porcelain', '--', 'package.json', 'src', 'public', 'README.md', 'packaging', 'docs', 'scripts/pack.sh'));
assert.equal(path.basename(zip), `badminton-api-${version}-${revision}${dirty ? '-dirty' : ''}.zip`, '分发包版本不符');
const runtime = git('ls-files', '-z', '--', 'src', 'public').split('\0').filter(file =>
  /^(?:src\/.+\.ts|(?:public|src\/trace\/page)\/.+\.(?:html|css|js|svg))$/.test(file) &&
  !file.startsWith('src/eval/') && !/\.(?:spec|test)\./.test(file));
const expected = ['MANUAL.md', 'README.md', 'build-info.json', 'package.json',
  'start-windows.bat', 'import-login-windows.bat', 'start-mac.command', 'import-login-mac.command', ...runtime];
const names = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trimEnd().split('\n');
for (const name of names) {
  assert.ok(name.startsWith('badminton-api/') && !name.includes('\\') &&
    !/(^|\/)(?:\.{1,2}|data|docs|node_modules|handoff|notes\.local|\.booking-executor)(\/|$)/.test(name),
    '压缩包中出现禁止的路径');
}
const files = names.filter(name => !name.endsWith('/')).map(name => name.slice('badminton-api/'.length));
assert.deepEqual(files.sort(), expected.sort(), '分发包文件清单不符');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'court-package-'));
const app = path.join(temp, 'badminton-api');
let server;
try {
  execFileSync('unzip', ['-q', zip, '-d', temp]);
  for (const file of expected) {
    const unpacked = path.join(app, file);
    assert.ok(fs.lstatSync(unpacked).isFile(), '包内只允许普通文件');
    if (file === 'build-info.json') continue;
    const source = file === 'MANUAL.md' ? 'README.md'
      : file === 'README.md' || /\.(bat|command)$/.test(file) ? 'packaging/' + file : file;
    let content = fs.readFileSync(path.join(root, source), 'utf8');
    if (file === 'MANUAL.md') content = content.split(/\r?\n/).filter(line => !line.includes('docs/screenshot.png')).join('\n');
    if (file.endsWith('.bat')) content = content.replace(/\r?\n/g, '\r\n');
    assert.ok(fs.readFileSync(unpacked, 'utf8') === content, `解压内容不符 ${file}`);
  }
  const info = JSON.parse(fs.readFileSync(path.join(app, 'build-info.json'), 'utf8'));
  assert.deepEqual(info, { version, revision, dirty });

  // 使用解压出的真实入口，但仅在临时目录、随机回环端口上运行。
  process.chdir(app);
  const listen = http.Server.prototype.listen;
  http.Server.prototype.listen = function () {
    server = this;
    return listen.call(this, 0, '127.0.0.1');
  };
  const get = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('分发包启动不应请求外部服务'); };
  await import(pathToFileURL(path.join(app, 'src/server.ts')).href);
  if (!server.listening) await once(server, 'listening');
  const { runtime } = await import(pathToFileURL(path.join(app, 'src/core/runtime.ts')).href);
  assert.deepEqual(runtime, { ...info, node: process.version, source: 'package' });
  const address = server.address();
  assert.equal(address.address, '127.0.0.1');
  assert.ok(address.port > 0);
  const read = async route => {
    const response = await get(`http://127.0.0.1:${address.port}${route}`,
      { redirect: 'error', signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200, route);
    return response.text();
  };
  assert.deepEqual(JSON.parse(await read('/api/modules')).modules.map(mod => mod.id), ['badminton']);
  const html = await read('/');
  assert.ok(html.includes('id="agent"'), '分发包首页缺少订场助手');
  for (const [, asset] of html.matchAll(/(?:src|href)="(\/[^"]+)"/g)) {
    assert.ok((await read(asset)).trim(), `静态资源为空 ${asset}`);
  }
  assert.ok(!fs.existsSync(path.join(app, 'data/tasks.json')), '空包启动不应生成预约任务');
} finally {
  if (server?.listening) {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
  process.chdir(root);
  fs.rmSync(temp, { recursive: true, force: true });
}
console.log(`默认分发包清单与隔离启动通过，共 ${files.length} 个文件`);
