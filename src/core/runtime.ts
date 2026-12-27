import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type RuntimeInfo = {
  version: string;
  revision: string;
  dirty?: boolean;
  node: string;
  source: 'git' | 'package' | 'unknown';
};

const versionPattern = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const revisionPattern = /^[0-9a-f]{7,40}$/;

/** 版本不可用时仍允许启动，不接收分发包内的路径、命令或自由文本。 */
export function readRuntime(root: string): RuntimeInfo {
  const info: RuntimeInfo = { version: '未知', revision: '未知', node: process.version, source: 'unknown' };
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string' && versionPattern.test(pkg.version)) info.version = pkg.version;
    if (fs.existsSync(path.join(root, '.git'))) {
      const git = (...args: string[]) => execFileSync('git', ['--no-optional-locks', ...args], {
        cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500,
      }).trim();
      const revision = git('rev-parse', '--short', 'HEAD');
      const dirty = !!git('status', '--porcelain', '--', 'package.json', 'src', 'public', 'README.md', 'packaging', 'docs', 'scripts/pack.sh');
      if (revisionPattern.test(revision)) return { ...info, revision, dirty, source: 'git' };
    } else if (fs.existsSync(path.join(root, 'build-info.json'))) {
      const build = JSON.parse(fs.readFileSync(path.join(root, 'build-info.json'), 'utf8'));
      if (build.version === info.version && typeof build.revision === 'string' &&
          revisionPattern.test(build.revision) && typeof build.dirty === 'boolean') {
        return { ...info, revision: build.revision, dirty: build.dirty, source: 'package' };
      }
    }
  } catch { /* 不打印配置和 Git 错误原文 */ }
  return info;
}

// 进程启动时只读取一次。调度和复盘使用相同快照，不在首发时调用 Git。
export const runtime = Object.freeze(readRuntime(path.resolve(import.meta.dirname, '../..')));

export function runtimeLabel(info: RuntimeInfo): string {
  const version = versionPattern.test(info.version) ? info.version : '未知';
  const revision = revisionPattern.test(info.revision) ? info.revision : '未知';
  const source = info.source === 'git' ? '工作树' : info.source === 'package' ? '分发包' : '来源未知';
  const node = /^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(info.node) ? info.node : '未知';
  return `${source} ${version} · 提交 ${revision}${info.dirty === true ? '（含未提交改动）' : ''} · Node ${node}`;
}
