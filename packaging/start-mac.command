#!/bin/bash
# 双击启动订场服务（macOS）。这个窗口就是服务本身：关掉窗口，任务就停了。
cd -- "$(dirname -- "$0")" || exit 1
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
URL="http://127.0.0.1:8790"

pause() { read -r -p "按回车关闭窗口…" _; }

if ! command -v node >/dev/null 2>&1; then
  echo "没找到 Node.js。请到 https://nodejs.org 下载安装 22.18 或更新的版本（选 LTS），装好后再双击本文件。"
  pause; exit 1
fi
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)'; then
  echo "Node.js 版本太旧（当前 $(node -v)），需要 22.18 或更新的版本：https://nodejs.org"
  pause; exit 1
fi

port_status=0
node -e '
const http = require("http");
const req = http.get("http://127.0.0.1:8790/api/modules", { timeout: 2000 }, (res) => {
  if (res.statusCode === 401 && res.headers["x-badminton-login"] === "required") process.exit(10);
  let body = "";
  res.on("data", (c) => (body += c));
  res.on("end", () => {
    try {
      const data = JSON.parse(body);
      process.exit(res.statusCode === 200 && Array.isArray(data.modules) ? 10 : 20);
    } catch {
      process.exit(20);
    }
  });
});
req.on("timeout", () => { req.destroy(); process.exit(20); });
req.on("error", (err) => process.exit(err && err.code === "ECONNREFUSED" ? 0 : 20));
' || port_status=$?

if [ "$port_status" -eq 10 ]; then
  echo "订场服务已经在运行，直接打开网页。"
  open "$URL"
  exit 0
fi
if [ "$port_status" -eq 20 ]; then
  echo "端口 8790 已被其他程序占用，请先关闭占用该端口的程序后再试。"
  pause; exit 1
fi

echo "订场服务启动中，浏览器会自动打开 $URL"
echo "抢场期间别关这个窗口。运行期间电脑不会自动睡眠，但合盖仍会睡。"
(
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    sleep 0.5
    if curl -sf --max-time 1 "$URL/" >/dev/null 2>&1; then
      open "$URL"
      exit 0
    fi
  done
) &
opener_pid=$!
# caffeinate -i：服务运行期间阻止系统空闲睡眠，保证开售那一刻程序醒着
caffeinate -i node src/server.ts
server_status=$?
kill "$opener_pid" 2>/dev/null || true
if [ "$server_status" -ne 0 ]; then
  echo "订场服务异常退出（退出码 $server_status）。如提示 EADDRINUSE，说明端口 8790 被其他程序占用。"
fi
pause
exit "$server_status"
