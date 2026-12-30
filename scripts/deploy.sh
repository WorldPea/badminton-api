#!/bin/bash
# 在本机使用 EGO 的阿里云登录态，不保存云端凭证。
set -euo pipefail
cd -- "$(dirname -- "$0")/.."

case "$#:${1:-}" in
  0:) mode=deploy ;;
  1:--check) mode=check ;;
  *) echo '用法：bash scripts/deploy.sh [--check]' >&2; exit 2 ;;
esac

ego=$(command -v ego-browser || true)
ego=${ego:-"$HOME/.local/bin/ego-browser"}
if [ ! -x "$ego" ]; then echo '缺少 ego-browser。' >&2; exit 1; fi
if [ ! -f deploy.local.json ]; then echo '请先按 docs/deploy.md 配置本机 deploy.local.json。' >&2; exit 1; fi

commit=$(git rev-parse --verify HEAD)
revision=$(git rev-parse --short "$commit")
archive=
check_source() {
  local changes
  changes=$(git status --porcelain --untracked-files=all)
  if [ -n "$changes" ] || [ "$(git rev-parse --verify HEAD)" != "$commit" ]; then
    echo '本地有未提交的改动或版本已变。请先核对 git status，部署不会自动提交或推送。' >&2
    exit 1
  fi
}

if [ "$mode" = deploy ]; then
  check_source
  node scripts/check-deploy-github.mjs "$commit"
  echo "本地检查版本 $revision"
  npm run typecheck
  npm test
  check_source
  bash scripts/pack.sh
  archive="$PWD/dist/badminton-api-$(node -p "require('./package.json').version")-$revision.zip"
  node scripts/verify-package.mjs "$archive"
  node scripts/check-deploy-github.mjs "$commit"
  check_source
fi

"$ego" skill >/dev/null
space="羽毛球部署-$revision-$$"
echo '通过 EGO 连接阿里云 Workbench'
reply=$(node -e '
  const [space, revision, archive] = process.argv.slice(1);
  const url = require("node:url").pathToFileURL(process.cwd()+"/scripts/deploy-workbench.mjs");
  console.log(`const {run} = await import(${JSON.stringify(url)});`);
  console.log(`await run(createTaskSpace, ...${JSON.stringify([space, revision, archive])});`);
' "$space" "$revision" "$archive" | "$ego" nodejs 2>&1 | awk '
  /^BADMINTON (OK|ERR) / {sub(/^BADMINTON /, ""); print; next}
  /^BADMINTON / {sub(/^BADMINTON /, ""); print > "/dev/stderr"; fflush()}
') || true
case "$reply" in
  "OK "*) echo "${reply#OK }"; status=0 ;;
  "ERR "*) echo "${reply#ERR }" >&2; status=1 ;;
  *)
    echo '未收到云端结果。请先查看 EGO 终端或用 --check 只读核对，不要重复发布。' >&2
    exit 1 ;;
esac
if ! echo "const task=await useTaskSpace('$space'); await task.finish({keep:[]});" | "$ego" nodejs >/dev/null 2>&1; then
  echo '已收到云端结果，EGO 任务窗口未自动关闭。' >&2
fi
exit "$status"
