# 一键更新阿里云上的订场服务

在这台 Mac 的项目根目录运行。下面的命令只检查云端服务和任务，允许本地有未提交的改动，也不检查 GitHub。

```bash
bash scripts/deploy.sh --check
```

正式部署前，先用 `git add` 和 `git commit` 提交要发布的改动，再用 `git push origin main` 推送。等 [GitHub Actions 的 CI](https://github.com/WorldPea/badminton-api/actions/workflows/ci.yml) 通过后，运行下面的命令。脚本不会自动提交、推送或触发 CI。

```bash
bash scripts/deploy.sh
```

正式部署需要本机 GitHub CLI（`gh`）已登录，能读取 `WorldPea/badminton-api` 的分支和 Actions 记录。可用 `gh auth status` 检查登录状态。

本机需有 EGO、已登录的阿里云控制台和项目开发环境。脚本使用 Workbench 的免密连接，关闭“自动授权安全组规则”。项目根目录的 `deploy.local.json` 只保存区域和实例 ID，Git 已忽略该文件。换电脑时按控制台的实际值填写，不放密码、私钥或令牌。

```json
{
  "regionId": "cn-beijing",
  "instanceId": "i-替换为实例ID"
}
```

## 发布时会发生什么

脚本在本地测试前和分发包校验后各查询一次 GitHub。两次都要求本地完整提交号与远端 `main` 最新提交相同，且这个提交在 `main` 上的最新一次 `ci.yml` 运行已成功完成。推送和手动触发的运行均可。没有记录、仍在运行、失败、取消或查询异常时均会停止，不会回退到更早的成功记录。

首次从手工发布的网页登录版本切换时，脚本会逐个比对云端与正式包的 `package.json`、`src/` 和 `public/`。任何运行文件不同都会在停机前中止。网页服务重启后需要重新登录，原账号保留。

1. 本地运行类型检查、离线测试、默认打包和分发包校验。打包只收录 Git 已跟踪的程序文件，因此有未提交改动时会先停下。不会传输本地 `data/`、私有配置或全量包。
2. 通过 Workbench 终端分块传输并校验 SHA-256。云端用已有的 Python 3 检查服务、任务和执行标记。运行中、正在捡漏、进入开抢前 5 分钟或有未核对的交易时暂停发布。部署期间请避免新建或修改任务。
3. 新版放在 `/opt/badminton-api/releases/<提交号>`。复用 `/var/lib/badminton-api`，保留旧版。正常停止网页服务和监控后，切换 `current` 软链接，启动两个服务。同一版本通过检查后直接结束，不重启。
4. 核对 `badminton-api.service` 和 `badminton-watch.service` 两个进程的实际目录、订场执行标记和等待任务。只请求本机 `127.0.0.1:18790/api/modules` 验证网页，支持已启用网页登录的服务。脚本不调用场馆接口。正常启动会按原有设置恢复调度和登录态监控。

## 失败时

- 新版启动或健康检查失败，确认能安全停机时会切回旧版并再次验收。回退只切换程序，不回写旧数据。
- 连接中断或没收到结果时，先用 `--check` 核对实际版本。不要直接重复发布，也不要手动删除 `.booking-executor`。如有在途交易或标记未释放，按[执行权恢复说明](scheduler.md#同一份任务只由一个进程执行)核对。
- 旧版本目录仍然保留。目标目录已存在且并非当前版本时，脚本不会覆盖。发布不修改 systemd 配置、网页账号或域名设置。
