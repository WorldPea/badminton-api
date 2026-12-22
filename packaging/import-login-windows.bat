@echo off
setlocal
chcp 65001 >nul
rem 导入登录态（Windows）：把抓包导出的 HAR 文件拖到本文件图标上。
rem 仓库里存 LF，打包脚本会转成 CRLF。
if not "%~1"=="" set "HAR_FILE=%~f1"
pushd "%~dp0" || (
  echo 无法进入程序所在目录。
  pause
  exit /b 1
)
where node >nul 2>nul
if errorlevel 1 goto nonode
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)"
if errorlevel 1 goto oldnode
if not defined HAR_FILE goto usage
if not exist "%HAR_FILE%" goto nofile
node src/cli.ts token --from-har "%HAR_FILE%"
pause
exit /b

:usage
echo 用法：抓包工具对 h5api.m.taobao.com 开启 HTTPS 解密，在电脑版微信里打开乐动力小程序随便点几下，
echo 把抓到的请求导出成 HAR 文件，再把 HAR 文件拖到本文件的图标上。
pause
exit /b 1

:nofile
echo 找不到 HAR 文件：%HAR_FILE%
pause
exit /b 1

:nonode
echo 没找到 Node.js。请到 https://nodejs.org 下载安装 22.18 或更新的版本（选 LTS）。
pause
exit /b 1

:oldnode
for /f "delims=" %%v in ('node -v') do set "NODE_VER=%%v"
echo Node.js 版本太旧（当前 %NODE_VER%），需要 22.18 或更新的版本：https://nodejs.org
pause
exit /b 1
