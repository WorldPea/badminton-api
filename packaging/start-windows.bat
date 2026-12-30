@echo off
setlocal
chcp 65001 >nul
rem 双击启动订场服务（Windows）。这个窗口就是服务本身：关掉窗口，任务就停了。
rem 仓库里存 LF，打包脚本会转成 CRLF。
pushd "%~dp0" || (
  echo 无法进入程序所在目录。
  pause
  exit /b 1
)
title 订场服务
where node >nul 2>nul
if errorlevel 1 goto nonode
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)"
if errorlevel 1 goto oldnode
node -e "const h=require('http');const r=h.get('http://127.0.0.1:8790/api/modules',{timeout:2000},res=>{if(res.statusCode===401&&res.headers['x-badminton-login']==='required')process.exit(10);let s='';res.on('data',c=>s+=c);res.on('end',()=>{try{process.exit(res.statusCode===200&&Array.isArray(JSON.parse(s).modules)?10:20)}catch{process.exit(20)}})});r.on('timeout',()=>{r.destroy();process.exit(20)});r.on('error',e=>process.exit(e&&e.code==='ECONNREFUSED'?0:20))"
if errorlevel 20 goto portbusy
if errorlevel 10 goto running

echo 订场服务启动中，浏览器会自动打开 http://127.0.0.1:8790
echo 抢场期间别关这个窗口，电脑别睡眠。
if not defined CI start "" /min cmd /c "ping -n 3 127.0.0.1 >nul & start http://127.0.0.1:8790"
node src/server.ts
if errorlevel 1 echo 订场服务异常退出。如提示 EADDRINUSE，说明端口 8790 被其他程序占用。
pause
exit /b

:running
echo 订场服务已经在运行，直接打开网页。
if not defined CI start "" "http://127.0.0.1:8790"
exit /b

:portbusy
echo 端口 8790 已被其他程序占用，请先关闭占用该端口的程序后再试。
pause
exit /b 1

:nonode
echo 没找到 Node.js。请到 https://nodejs.org 下载安装 22.18 或更新的版本（选 LTS），装好后再双击本文件。
pause
exit /b 1

:oldnode
for /f "delims=" %%v in ('node -v') do set "NODE_VER=%%v"
echo Node.js 版本太旧（当前 %NODE_VER%），需要 22.18 或更新的版本：https://nodejs.org
pause
exit /b 1
