import { spawnSync } from 'node:child_process';

const repo = 'WorldPea/badminton-api';
const commit = process.argv[2];

function stop(message) {
  console.error(message);
  process.exit(1);
}

function github(path, label) {
  const result = spawnSync('gh', ['api', '--hostname', 'github.com', `repos/${repo}/${path}`], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
  });
  if (result.error?.code === 'ENOENT') stop('缺少 GitHub CLI（gh），无法核对远端版本和 CI。');
  if (result.status !== 0) stop(`无法查询 GitHub ${label}，请检查网络、gh 登录状态和仓库读取权限。`);
  try {
    return JSON.parse(result.stdout);
  } catch {
    stop(`GitHub ${label} 返回内容异常，已停止部署。`);
  }
}

if (!/^[0-9a-f]{40}$/.test(commit)) stop('无法确定本地完整提交号。');
const main = github('branches/main', 'main')?.commit?.sha;
if (!/^[0-9a-f]{40}$/.test(main)) stop('无法确定 GitHub main 的最新提交。');
if (main !== commit) {
  stop(`本地提交 ${commit} 与 GitHub main 的 ${main} 不一致，请先核对并同步代码。`);
}

// 只看最新一次运行，直接按 success 筛选会漏掉后续失败或仍在排队的重跑。
const runs = github(`actions/workflows/ci.yml/runs?branch=main&head_sha=${commit}&per_page=1`, 'CI')?.workflow_runs;
const run = Array.isArray(runs) && runs[0];
if (run?.path !== '.github/workflows/ci.yml' || run.head_branch !== 'main' || run.head_sha !== commit ||
    !['push', 'workflow_dispatch'].includes(run.event)) {
  stop('没有找到该提交在 main 上的有效 CI 记录，请检查 GitHub Actions。');
}
if (run.status !== 'completed' || run.conclusion !== 'success') {
  const state = run.status === 'completed' ? '已结束但未通过' : '尚未完成';
  const page = Number.isSafeInteger(run.id) ? `runs/${run.id}` : 'workflows/ci.yml';
  stop(`该提交的最新 CI ${state}，已停止部署。详情请看 https://github.com/${repo}/actions/${page}`);
}
console.log(`GitHub main 与本地提交一致，CI 已通过（${commit.slice(0, 7)}）。`);
