#!/bin/bash
# 双击导入登录态（macOS）。需要先打开 Proxyman，并对 h5api.m.taobao.com 开启 SSL 解密。
cd -- "$(dirname -- "$0")" || exit 1
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/Applications/Proxyman.app/Contents/MacOS"

pause() { read -r -p "按回车关闭窗口…" _; }

if ! command -v node >/dev/null 2>&1; then
  echo "没找到 Node.js。请到 https://nodejs.org 下载安装 22.18 或更新的版本（选 LTS）。"
  pause; exit 1
fi
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)'; then
  echo "Node.js 版本太旧（当前 $(node -v)），需要 22.18 或更新的版本：https://nodejs.org"
  pause; exit 1
fi
echo "接下来 2 分钟内，请在电脑版微信里打开乐动力小程序，随便切换一个页面。"
node src/cli.ts token --proxy
pause
