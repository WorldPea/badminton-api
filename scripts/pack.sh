#!/bin/bash
# 打一个给别人用的源码包：dist/badminton-api-<版本>-<提交号>.zip（macOS / Windows 通用）。
# 默认只放运行需要的文件、启动脚本和使用说明，不带 data/、*.local.json、notes.local/、handoff/、docs/ 和测试。
# --full：另外带上 data/（登录态、手机号、Server酱密钥、订单都在里面）、docs/ 和测试，文件名带 -full；
#         仍然排除 handoff/、*.local.json、notes.local/ 等本机私有和密钥文件。
#         包里等待中的任务一律标为已取消，免得在对方电脑上用你的账号开抢。只发给信得过的人。
set -euo pipefail
cd -- "$(dirname -- "$0")/.."

full=false
if [ "$#" -gt 1 ]; then
  echo "用法：bash scripts/pack.sh [--full]" >&2
  exit 1
fi
case "${1:-}" in
  '') ;;
  --full) full=true ;;
  *) echo "用法：bash scripts/pack.sh [--full]" >&2; exit 1 ;;
esac

for tool in node git zip; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "缺少打包依赖：$tool" >&2
    exit 1
  fi
done

for required in \
  package.json \
  README.md \
  packaging/README.md \
  packaging/start-mac.command \
  packaging/import-login-mac.command \
  packaging/start-windows.bat \
  packaging/import-login-windows.bat; do
  if [ -L "$required" ] || [ ! -f "$required" ] || [ ! -s "$required" ]; then
    echo "缺少入口文件或文件异常，已停止打包：$required" >&2
    exit 1
  fi
done

name=badminton-api
version=$(node -e '
  const fs = require("fs");
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  if (typeof pkg.version !== "string" || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(pkg.version)) {
    console.error("package.json 缺少有效的 version 字段");
    process.exit(1);
  }
  process.stdout.write(pkg.version.trim());
')
revision=$(git rev-parse --short HEAD)
rev=$revision
changes=$(git status --porcelain -- package.json src public README.md packaging docs scripts/pack.sh)
dirty=false
if [ -n "$changes" ]; then
  dirty=true
  rev="$rev-dirty"
fi
if $full; then rev="$rev-full"; fi
out="$PWD/dist/$name-$version-$rev.zip"

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
dest="$stage/$name"
mkdir -p "$dest"
printf '{"version":"%s","revision":"%s","dirty":%s}\n' "$version" "$revision" "$dirty" > "$dest/build-info.json"

copy_tracked() {
  local f="$1"
  if [ -L "$f" ]; then
    echo "包内不允许符号链接，已停止打包：$f" >&2
    exit 1
  fi
  if [ ! -f "$f" ]; then
    echo "已跟踪文件在工作树中缺失，已停止打包：$f" >&2
    exit 1
  fi
  mkdir -p "$dest/$(dirname -- "$f")"
  cp -- "$f" "$dest/$f"
}

# 运行文件只取 git 已跟踪的（不含测试和离线评测），未跟踪的文件进不来
while IFS= read -r -d '' f; do
  case "$f" in
    *.test.ts|*.test.js|*.test.mjs|*.spec.ts|src/eval/*) continue ;;
  esac
  copy_tracked "$f"
done < <(git ls-files -z -- package.json 'src/*.ts' 'src/trace/page/*' 'public/*')

cp -- packaging/README.md "$dest/README.md"
# 截图里有订单号，默认包不带截图
node -e '
  const fs = require("fs");
  const lines = fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/);
  const kept = lines.filter((line) => !line.includes("docs/screenshot.png"));
  fs.writeFileSync(process.argv[2], kept.join("\n"));
' README.md "$dest/MANUAL.md"

cp -- packaging/start-mac.command packaging/import-login-mac.command "$dest/"
chmod 755 "$dest/start-mac.command" "$dest/import-login-mac.command"

for bat in start-windows.bat import-login-windows.bat; do
  # Windows 批处理用 CRLF
  node -e '
    const fs = require("fs");
    const content = fs.readFileSync(process.argv[1], "utf8").replace(/\r?\n/g, "\r\n");
    fs.writeFileSync(process.argv[2], content);
  ' "packaging/$bat" "$dest/$bat"
done

# 入口文件完整性检查：避免产出缺少关键入口的坏包
for entry in \
  package.json \
  build-info.json \
  src/server.ts \
  src/cli.ts \
  src/executionOwner.ts \
  src/reviewExecution.ts \
  src/core/diagnostics.ts \
  src/core/runtime.ts \
  src/modules/badminton/bookingRequest.ts \
  src/shared/money.ts \
  public/index.html \
  README.md \
  MANUAL.md \
  start-mac.command \
  import-login-mac.command \
  start-windows.bat \
  import-login-windows.bat; do
  if [ -L "$dest/$entry" ] || [ ! -f "$dest/$entry" ] || [ ! -s "$dest/$entry" ]; then
    echo "包内缺少必需入口文件，已停止打包：$entry" >&2
    exit 1
  fi
done

run_hard_check() {
  local mode="$1"
  node -e '
    const fs = require("fs");
    const path = require("path");
    const root = process.argv[1];
    const mode = process.argv[2];

    const alwaysForbiddenExact = new Set([
      "handoff", "notes.local", "dist", ".git", "node_modules", ".DS_Store", ".env", ".booking-executor",
    ]);
    const baseForbiddenExact = new Set([
      "data", "docs", "config.json", "tasks.json",
    ]);
    const alwaysForbiddenPatterns = [
      /\.local\.json$/i,
      /\.tmp$/i,
      /^\.env\./i,
    ];
    const baseForbiddenPatterns = [
      /\.har$/i,
      /\.log$/i,
      /\.jsonl$/i,
      /^credentials/i,
      /\.(test|spec)\.(ts|js|mjs|cjs)$/i,
    ];
    const placeholders = /\b(?:13800138000|13800000000|13900001111)\b/g;
    const leakRegex = /(^|[^0-9])1[3-9][0-9]{9}([^0-9]|$)|SCT[0-9A-Za-z]{10,}|sk-[A-Za-z0-9_-]{16,}|[0-9]{20,}|\/Users\/|\/home\/[A-Za-z0-9._-]+\/|[A-Za-z]:(?:\/|\\{1,2})Users(?:\/|\\{1,2})/;

    const badFiles = [];
    const leaks = [];

    function walk(dir) {
      const entries = fs.readdirSync(dir);
      for (const name of entries) {
        const fullPath = path.join(dir, name);
        const rel = path.relative(root, fullPath).split(path.sep).join("/");
        const stat = fs.lstatSync(fullPath);

        if (stat.isSymbolicLink()) {
          badFiles.push(`${rel}（符号链接）`);
          continue;
        }
        const forbiddenAlways =
          alwaysForbiddenExact.has(name) ||
          alwaysForbiddenPatterns.some((re) => re.test(name));
        const forbiddenBase =
          mode === "base" && (
            baseForbiddenExact.has(name) ||
            baseForbiddenPatterns.some((re) => re.test(name)) ||
            rel === "src/eval" ||
            rel.startsWith("src/eval/")
          );
        if (forbiddenAlways || forbiddenBase) {
          badFiles.push(rel);
          continue;
        }
        if (stat.isDirectory()) {
          walk(fullPath);
          continue;
        }
        if (mode === "base" && stat.isFile()) {
          if (leakRegex.test(rel.replace(placeholders, ""))) {
            leaks.push(`${rel}: 文件名命中敏感模式`);
          }
          const content = fs.readFileSync(fullPath, "utf8");
          const lines = content.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            const sanitized = lines[i].replace(placeholders, "<placeholder>");
            if (leakRegex.test(sanitized)) {
              leaks.push(`${rel}:${i + 1}`);
              break;
            }
          }
        }
      }
    }

    walk(root);
    if (badFiles.length > 0) {
      console.error("包里出现了不该带的文件，已停止：\n" + badFiles.join("\n"));
      process.exit(1);
    }
    if (leaks.length > 0) {
      console.error("疑似个人信息或密钥，已停止打包：\n" + leaks.join("\n"));
      process.exit(1);
    }
  ' "$dest" "$mode"
}

# 发出去之前的硬检查：基础部分不许有数据/私有/测试文件，不许有手机号、密钥、订单号和本机路径
run_hard_check base

if $full; then
  # 以下是明确要求带上的个人内容（data/、docs/、测试）；handoff/ 与 *.local.json 等仍必须排除
  while IFS= read -r -d '' f; do
    copy_tracked "$f"
  done < <(git ls-files -z -- docs 'src/*.test.ts' 'src/eval/*' src/registry.snapshot.json \
    scripts/pack.sh .gitignore packaging/README.md packaging/start-mac.command packaging/import-login-mac.command \
    packaging/start-windows.bat packaging/import-login-windows.bat)

  cp -- README.md "$dest/MANUAL.md"                                # docs/ 带上了，截图保留

  if [ -d data ]; then
    node -e '
      const fs = require("fs");
      const path = require("path");
      const srcRoot = process.argv[1];
      const dstRoot = process.argv[2];
      const excludedExact = new Set([
        ".DS_Store", "handoff", "notes.local", ".git", "node_modules", "dist", ".env", ".booking-executor",
      ]);
      const excludedPatterns = [/\.tmp$/i, /\.local\.json$/i, /^\.env\./i];

      function copyDir(src, dst) {
        fs.mkdirSync(dst, { recursive: true });
        for (const name of fs.readdirSync(src)) {
          if (excludedExact.has(name) || excludedPatterns.some((re) => re.test(name))) continue;
          const srcPath = path.join(src, name);
          const dstPath = path.join(dst, name);
          const stat = fs.lstatSync(srcPath);
          if (stat.isSymbolicLink()) continue;
          if (stat.isDirectory()) copyDir(srcPath, dstPath);
          else if (stat.isFile()) fs.copyFileSync(srcPath, dstPath);
        }
      }

      copyDir(srcRoot, dstRoot);
    ' data "$dest/data"
  fi

  if [ -f "$dest/data/tasks.json" ]; then
    # 只改包里的副本：等待中、进行中的任务标为已取消，本机的任务不动
    node -e '
      const fs = require("fs");
      const file = process.argv[1];
      const tasks = JSON.parse(fs.readFileSync(file, "utf8"));
      const now = Date.now();
      let n = 0;
      for (const t of tasks) {
        if (t.status !== "waiting" && t.status !== "running") continue;
        t.status = "cancelled";
        t.finishedAt = now;
        const logs = Array.isArray(t.logs) ? t.logs : [];
        t.logs = [...logs, { at: now, text: "打包分发时取消：只保留记录，不在这台电脑上执行" }];
        n++;
      }
      fs.writeFileSync(file, JSON.stringify(tasks, null, 2) + "\n", { mode: 0o600 });
      console.log(`包里 ${n} 个等待中的任务已标为已取消`);
    ' "$dest/data/tasks.json"
  fi

  # --full 也必须阻止 handoff/、*.local.json、notes.local/ 等密钥和私有目录混入
  run_hard_check full
fi

tmpzip="$stage/$name.zip"
(cd "$stage" && zip -qrX "$tmpzip" "$name")
mkdir -p dist
mv -f "$tmpzip" "$out"

echo "已生成 ${out}（$(du -h "$out" | cut -f1 | tr -d ' ')）"
if $dirty; then echo "注意：包里含未提交的改动，文件名带 -dirty"; fi
if $full; then
  echo "注意：这个包里有你的登录态、手机号和 Server酱密钥，只发给信得过的人。想作废登录态，在小程序里退出登录即可。"
fi
