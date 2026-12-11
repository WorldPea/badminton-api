# badminton-api

乐动力（阿里体育）场馆订场的命令行客户端。到点查场、按优先级选场、创建**未支付**订单，
付款仍然由本人在微信小程序里完成。

- 目标场馆：乐动力小程序羽毛球场馆（具体 `stadiumId` 在 `data/config.json` 中配置）
- 语言：TypeScript，直接用 Node 24 的类型擦除跑，无构建、无第三方依赖
- 协议：阿里 MTOP 网关 `h5api.m.taobao.com`，签名与下单 `sign` 头均已按小程序源码复现

## 为什么是 TypeScript

不是为了跟现有技术栈一致，而是这条链路上有一处字节级敏感的细节：下单签名是

```js
SHA256(JSON.stringify({ reserveIds, contactMobile, timestamp, nonce }) + 'sports-gym-client')
```

`JSON.stringify` 的字段顺序、数字格式、字符串转义都会改变哈希。用 Node 跑，

1. 和小程序同源（都是 JS），字段顺序天然一致，不用手写序列化；
2. Node 24 直接执行 `.ts`，零构建、零依赖（`node:crypto` 给 md5/sha256，`fetch` 给请求）；
3. 逆向出来的逻辑是 JS，抄进 Python 反而多一层移植风险。

## 快速开始

```bash
cd ~/personal/badminton-api
node src/cli.ts doctor        # 体检
node src/cli.ts matrix --date 2026-12-10
node src/cli.ts book --date 2026-12-19 --now        # 干跑，不下单
```

`npm run xxx` 和 `node src/cli.ts xxx` 等价。

### 1. 导入登录态

接口需要 `x-centre-token`（登录态）和 `c`（MTOP 令牌）。脚本从 Proxyman 导出的 HAR 里取：

```bash
# 微信里打开乐动力小程序随便点一下（Proxyman 要对 h5api.m.taobao.com 开 SSL 解密）
node src/cli.ts token

# 系统代理没指向 Proxyman（比如停在 Clash 的 7890）时，用 --proxy 一条命令搞定：
# 切到 9090 → 等你在小程序里切个页面 → 抓到请求 → 导入 → 自动还原成原来的代理
node src/cli.ts token --proxy
```

`--proxy` 会在 `finally` 里还原 HTTP/HTTPS/SOCKS 三项并打印还原结果，Ctrl-C 也会先还原再退出；
12 秒没抓到就报错退出（可用 `--timeout 180` 放宽）。注意：小程序已有的长连接不会走新代理，
切完页面才有效。

也支持自己导出的 HAR：`node src/cli.ts token --from-har ~/Downloads/xxx.har`。

登录态写到 `data/credentials.json`（0600）。

- `c`（MTOP 令牌）：`Set-Cookie` 标称 `Max-Age=5400`（1.5 小时），但实测超出标称时间
  43 分钟后服务端仍接受，说明它不是硬过期。真失效时网关会返回 `FAIL_SYS_TOKEN_*`
  并在响应体里给新 `c`，脚本自动换上重签，并写回文件。
- `x-centre-token`（登录态）：44 字符 base64，解码是 32 字节不透明二进制，报文里没有
  任何过期信息。2026-12-08 的一次观测：12:18 导入的 token 到 13:52 仍可用，13:57 起
  返回 `FAIL_BIZ_SESSION_EXPIRED`，**但同一分钟小程序页面栈跳回了登录页（13:57:27）、
  15 秒后又静默登录回首页（13:57:42）**，所以分不清是自然到期还是人为退出登录。
  目前只能说：**寿命至少 1 小时 34 分，上限没测出来**。

  页面只显示「登录态已用 N 分钟」，超过 90 分钟变黄提醒，不做硬倒计时。

因此**每次抢场前重新抓一次 token** 仍然是最稳的做法：抢 07:00 的场，06:45 左右抓一次；
已挂的任务开抢时会自动用上新登录态，不用重挂。另：在小程序里点「退出登录」会立刻作废 token，脚本这边马上失效——重新打开小程序会
静默登录，再抓一次即可。

所以做法是：抢场前跑一次 `doctor`，报「登录态失效」就 `node src/cli.ts token` 重抓，
Proxyman 开着的情况下 30 秒能搞定。

### 2. 填配置

`data/config.json`（首次运行自动生成）：

```json
{
  "contactMobile": "下单预留手机号，必填",
  "plan": {
    "windows": [["10:00", "12:00"], ["14:00", "16:00"], ["16:00", "18:00"]],
    "courts": ["B7", "B6", "B5", "A7", "A6", "A5"],
    "courtsNeeded": 2
  },
  "release": { "daysBefore": 2, "time": "07:00:00", "tzOffset": "+08:00" },
  "maxPrice": 50000
}
```

- `windows`：按顺序尝试，第一个能凑够的窗口胜出
- `courtsNeeded`：每个窗口要几块场，凑不够就不订
- `release.daysBefore`：普通账户 2 天（T+2）、VIP 会员 6 天（T+6），按你的账号改
- `maxPrice`：金额上限（分），超了直接放弃
- `restoreProxy`（可选）：如 `"127.0.0.1:7890"`。`token --proxy` 开始时系统代理已经是 Proxyman 的话，抓完把 HTTP/HTTPS/SOCKS 改成这个地址（比如改回 Clash），不填就保持原样
- `cardPay`（可选）：`true` 时账户若有储值卡，按卡折扣建单并立即用余额支付（与小程序一致），抢到即已付款；无卡、带券或计价不一致时退回原价待支付。支付只调一次，失败会提醒 15 分钟内手动付款
- `serverChanKey`（可选）：[Server酱](https://sct.ftqq.com/) 的 SendKey。配了就把抢到/没抢到/建单结果未知/登录态失效等通知同时推到微信（免费每天 5 条）

### 3. 抢场

```bash
# 12-19 的场，12-17 07:00 开售，提前挂上（会等到点再发请求）
node src/cli.ts book --date 2026-12-19 --confirm

# 极速模式：跳过 3 项前置校验直接建单，开售前后 5 秒按 150ms 突发轮询
node src/cli.ts book --date 2026-12-19 --confirm --fast

# 只想看看会选哪些格、多少钱
node src/cli.ts book --date 2026-12-19 --now

# 临时改策略
node src/cli.ts book --date 2026-12-19 --window 20:00-22:00 --courts B7 --courts-needed 1 --confirm
```

不加 `--confirm` 永远是干跑。加了之后默认流程是：
开抢前 5 秒连接预热 → 并发执行三项前置校验（场次库存 / 下单条件 / 可用优惠） → 建单，**不会**调用任何支付接口。
加上 `--fast` 会跳过三项前置只读校验直打建单（账户有券时不提前拦截，适合 07:00 热门场）。

建单成功后打印订单号和 15 分钟支付倒计时；到小程序「我的 → 场馆订单」付款即可，
不付会自动取消，不产生费用。

## 网页界面

```bash
npm run serve          # 默认 http://127.0.0.1:8790
```

要挂定时抢场 / 捡漏过夜，别用终端前台或 `nohup` 起，改用下面的 launchd 托管。

### 后台常驻（launchd）

launchd 是 macOS 自带的后台服务管理器。交给它托管后，服务不属于任何终端窗口、Orca 或 AI 会话：
关窗口、断开远程、锁屏都不影响，进程意外退出 10 秒内自动拉起，重新登录电脑后也会自动启动。
（从终端或 AI 会话里起的进程，会话重连/重启时可能被一并清掉，曾因此差点错过 07:00 开抢。）

在 `~/Library/LaunchAgents/` 放两份配置，`node` 写绝对路径（`which node` 查，换 node 版本要跟着改）：

`com.badminton-api.server.plist`（订场服务，退出自动重启）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.badminton-api.server</string>
  <key>ProgramArguments</key><array><string>/path/to/node</string><string>src/server.ts</string></array>
  <key>WorkingDirectory</key><string>/path/to/badminton-api</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>/tmp/badminton-server.log</string>
  <key>StandardErrorPath</key><string>/tmp/badminton-server.log</string>
</dict></plist>
```

`com.badminton-api.token-watch.plist`（登录态探活）：同上，`Label` 换成 `com.badminton-api.token-watch`，
`ProgramArguments` 换成 `node src/tokenWatch.ts --interval 300 --max-hours 168`，日志写 `/tmp/badminton-token-watch.log`，
并**去掉 `KeepAlive`**——探活发现登录态失效会主动退出并通知，自动重启会反复弹通知。

```bash
# 启用（先停掉手动起的服务，否则会抢 8790 端口）
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.badminton-api.server.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.badminton-api.token-watch.plist

# 看状态：第一列有进程号就是在跑，第二列是上次退出码
launchctl list | grep badminton
tail -f /tmp/badminton-server.log

# 改完代码重启服务（任务会从 data/tasks.json 自动恢复）
launchctl kickstart -k gui/$(id -u)/com.badminton-api.server

# 停用（之后可删掉 plist 文件彻底还原）
launchctl bootout gui/$(id -u)/com.badminton-api.server
launchctl bootout gui/$(id -u)/com.badminton-api.token-watch
```

桌面上没有窗口或 Dock 图标；确认在跑可以打开 `http://127.0.0.1:8790`，或在「活动监视器」搜 `node`。
首次添加时 macOS 可能提示「已添加后台项目」，在「系统设置 → 通用 → 登录项与扩展」里能看到，别关掉它的后台权限。
托管只管进程存活：合盖或睡眠时照样不会跑，过夜要接电源、别合盖。

![控制台](docs/screenshot.png)

- 顶部：场馆、登录态年龄、最近一次探活；「夜间 / 白昼 / 热力」切换配色（记在浏览器本地，热力按价格给可订格分档着色）
- 日期条：7 天的可订格数与最低价，点开看场次矩阵（¥ 可订、已订、未开售）；点击任意可订格会自动把时段和场地置顶填入右侧「抢场」表单
- 抢场：窗口、场地优先级、块数、预留手机号；「试算」只读，「下单」建未支付单
- 定时抢场：挂任务到服务端，到点自己跑，页面关掉也不影响；实时预览开售日期与星期，支持勾选「极速模式」，带倒计时和逐条日志
- 捡漏：第三个 Tab，创建后立即低频轮询别人退掉的场，到截止时刻自动停；带截止时刻、轮询间隔、已轮询次数，登录态失效时任务列表会显示「等待登录态」
- 最近订单：打开即自动同步实时状态（待支付 / 已支付 / 已关闭 / 已退款）、建单时间与来源（网页 / 定时任务 / 捡漏任务 / 命令行）；未支付单显示「取消」，已支付单显示「退款」（先查可退金额并二次确认后原路退回），已关闭或已退完订单按钮自动置灰
- 建单后页面会给 15 分钟倒计时，并提供「取消这张单」

服务只监听 `127.0.0.1`，POST 会校验 `Origin`，不对外网开放。要手机上同局域网看，
自己改 `HOST` 之前想清楚：这个端口能下单、能退款。

### 定时抢场怎么跑

页面「定时抢场」里填目标日期、窗口、场地、提前几天和开售时刻，勾「到点自动建单」（抢热门场可额外勾「极速模式」）再点「挂任务」。

- 任务在**服务端**执行（`src/scheduler.ts`），不依赖浏览器：到点前静默等待，开售前 5 秒先做一次轻量连接预热并刷新令牌 `c`，开售前 1.5 秒起按 300ms 轮询场次矩阵，凑够块数后并发完成三项前置校验并建单，最后把订单号写进日志。
- **极速模式（可选）**：每次只抢 1 块场、离开售还有 2 分钟以上时走「准点狙击」（见下节）；没打中或不满足条件时退回轮询：跳过三项前置只读校验直接建单，并在开售前后 5 秒内将轮询收紧至 150ms（窗口结束后自动回落 300ms）；仅在服务端明确返回场被抢走业务错时安全重选，系统超时或网络异常仍绝不重试。
- 登录态在开抢前一刻才读：任务可以早早挂上，开售前重新 `npm run token` 即可，不用重挂。
- 开售前 5 分钟预检一次登录态，失效就弹 macOS 通知并每 30 秒重试，留时间重新抓 token。
- 开抢后查询超时、限流会退避重试；校验时场被别人抢走会重新选场；**建单请求一旦发出，遇到系统/网络不确定错误绝不重试**（可能已经建单），任务停在「失败」并通知你去小程序核对。
- 任务落盘在 `data/tasks.json`，服务重启后会按开售时刻重新挂上；重启时已错过开抢窗口的、或者正卡在
  建单那一步的任务直接标「失败」，不会重跑。已结束的任务可以点「移除」。
- 等待中、轮询中的任务点「取消」立刻生效；建单请求发出后就不能取消了。
- 不勾「到点自动建单」就是只探路：到点照样抢，命中后只记录不下单，适合先验证开售时间和命中率。
- 金额上限、块数凑不够、登录态过期都会让任务停在「失败」并写清原因，不会硬着头皮下单。

### 准点狙击（极速模式、每次 1 块场）

热门场开售约 1 秒内被抢光，而且有人用多个账号跑脚本，比的是**建单请求先到服务端**。轮询「看到可订再建单」至少慢一个矩阵往返，所以极速任务改成开售前备好单、按服务器时间准点直接建单（`src/snipe.ts`）：

| 时刻 | 做什么 |
|---|---|
| 开售前 5 分钟 | 预检登录态 |
| 开售前 90 秒 | 读整页矩阵列候选：按窗口、场地优先级，取**库存为 1** 的格子全部列上（开售前 `inSell` 都是未开售，不看它；库存 0 的格子开售后也订不到，自动跳过）；每个候选单独算好储值卡折扣 |
| 开售前 60 秒 / 15 秒 | 用 `mtop.common.gettimestamp` 校时：60 秒采 12 次，随即开始用 h2 PING 保活连接；15 秒再采 4 次复核，和前 12 次合在一起取往返最短的 3 个样本的偏差中位数（2026-12-11 复核单独 4 次直接覆盖，把偏差拉偏了 18ms）；从这一刻起落盘「建单中」，期间服务重启按结果未知处理 |
| 开售后约一个往返 | 第一发建单到达服务端（默认 = 实测往返耗时，保证不早到；`data/config.json` 的 `snipeMarginMs` 可改，负数 = 开售前到达） |
| 之后 | 按返回逐发补枪：未开售等业务拒单 → 同一场再打；被订走 → 立刻打下一个候选；锁失败（`PIECE_USER_RESERVE_LOCK_FAILED::系统繁忙`）在开售后 150ms 之后才回 → 这块场正被别人锁着，挪到候选末尾先打下一个；储值卡被拒 → 原价再打；超时/系统错误 → 结果未知，停。最多 10 发、到开售后 5 秒。到达早于开售后 100ms 的（按响应 `traceId` 里网关收到请求的时刻判断），业务拒单除「已被预订」外一律按未开售重打同一场、不去掉储值卡 |
| 没打中 | 转入轮询兜底，直到任务超时 |

为什么不并发、不提前连发——2026-12-09 实测的网关规则：

- 同一账号同一时刻只能有一张建单在处理，并发的第二张返回 `FAIL_BIZ_ACTION_TOO_FREQUENT`（多块场想同时抢只能多个账号）。
- 这道名额检查在业务校验之前：开售前到达、注定被拒的建单也会占住名额直到被拒（约 150–200ms），所以提前连发反而会挡住开售后的那一发。
- 被拒的建单返回后可以立刻再发；建单**成功**后有 5 秒以上冷却（`FAIL_BIZ_ORDER_CREATE_RATE_LIMIT`）。
- 对还超过 6 天的场建单返回 `FAIL_BIZ_RESERVE_MAX_DAY_OFFSET`（约 200ms）。
- 开售不一定准点：2026-12-10 实测矩阵翻成可订落在 T−193ms～T+48ms 之间（查一次矩阵服务端要处理约 200ms，只能夹到这么宽）；同一时刻建单在高峰期约 0.7 秒才返回。响应顶层的 `traceId` 第 9–21 位是网关收到请求的毫秒时间戳，可用来精确记每一发的到达时刻。

本机时钟不可信（2026-12-09 曾快 10.2 秒，让当天的高频轮询整段落在开售前），狙击全程只认服务器时间；校时后等待误差 < 0.1ms。所有网关请求默认走一条复用的 HTTP/2 长连接（`src/transport.ts`）：已建好的连接上一次请求约 15–40ms，原来 Node fetch（HTTP/1.1、空闲 4 秒断开）是 40–200ms；h2 连不上时自动退回 fetch。

### 捡漏怎么跑

热门场开售即秒光，但总有人退单。页面「捡漏」Tab 填目标日期、窗口、场地优先级、块数、手机号，再填「截止时间」（可选日期，比如捡周六的场盯到周五晚上；默认按退款阶梯算：退款按每个 1 小时格各自的开场走（≥24 小时全退、≥12 小时退 70%、≥6 小时退 50%、再晚不退，线上不能只退一单里的部分格）；工作日停在时段开场前 24 小时再提前 10 分钟，留时间决定退不退；周六日都是 1 小时格，盯到时段最后 1 小时的全额退款线、不留缓冲（比如 10–12 盯到前一天 11:00，这时抢到第一小时只能退 70%）；若已过默认截止则盯到开场。页面会提示截止离退款线是否够缓冲。多个时段的捡漏任务各时段分别按这条线截止。离最早时段的退款线 12 小时以前每 60 秒轮询一次，之后按设定间隔）和「间隔（秒）」（默认 10，最小 3），勾「命中自动建单」后点「挂捡漏任务」。不勾就是只探路。

- 创建后**立即**开始低频轮询（默认 10 秒，实际等待在 0.7~1.3 倍间隔内随机抖动，避免固定节奏），一直捡到截止时刻；截止后没捡到就标「失败：截止前没捡到」。不做开售前预检/预热，也没有极速模式。
- 每轮选场前自动剔除**已经开始**的窗口（不订已开打的场）；全部窗口都开始了就标「失败：目标时段都已开始」。
- 目标场地的目标时段上如果已有**你自己的订单**（`curUserOrder`），任务以成功结束：「该时段已有你的订单，停止捡漏」。注意：轮询已改成分页只读目标场地，所以只能发现**目标场地上**的本人订单；你在别的场地订了同时段，这里看不到。
- 登录态失效时任务**不结束**：保持运行、弹一次通知「捡漏暂停」，每 30 秒自动验证一次登录态；重新 `npm run token` 后自动继续，截止时刻不变。截止前没恢复就标「失败：截止前登录态未恢复」。暂停期间随时可取消。
- 重启恢复：捡漏任务按 `until` 判断是否错过（不是开售时刻+超时），停机期间过了截止就标失败，没到就接着捡，截止时间不会因重启后移。
- 命中建单、超金额上限、建单结果未知等结局与定时抢场一致；订单日志来源记为「捡漏任务」。

### 矩阵分页读取

`reserve.matrix.price` 不支持按场地/时段筛选，但分页按场地切、顺序固定（A1…A10,B1…B7,V1…V3，`pageNo` 从 0 开始）。整页 20 块场约 114KB；抢场/捡漏轮询现在首轮取整页建「场地名 → 序号」索引，之后只取覆盖目标场地的 1~2 个分页（目标序号分成连续段，超过 2 段就反复合并间隔最小的相邻两段；2 段并发请求），响应明显变小。分页结果缺目标场地时本轮自动退回整页并重建索引。局限：分页模式下只看得到目标场地的数据，本人订单检测也只覆盖目标场地；网页矩阵展示和「立即抢场」仍用整页。

## 命令

| 命令 | 作用 |
|---|---|
| `doctor` | 配置、登录态、场馆、最近 7 天可订情况 |
| `token` | 从 Proxyman / HAR 刷新登录态 |
| `matrix --date` | 打印场次矩阵（`¥` 可订、`×` 已订、`·` 无此时段） |
| `book --date [--confirm] [--fast]` | 选场并建单；默认干跑，`--fast` 跳过前置校验 |
| `order --id` | 查订单状态与子订单 |
| `cancel --id` | 取消未支付订单，或对已支付订单发起原路退款 |
| `count` | 「我的」页各状态订单数 |
| `token-watch` | 每 5 分钟探活一次登录态，记录到 `data/token-life.log`，失效时通知 |
| `serve` | 起本地网页服务，浏览器打开 `http://127.0.0.1:8790` |

`book` 还支持 `--fast`（极速模式，跳过三项前置只读校验并在开售 5 秒内 150ms 突发轮询）、`--days-before`、`--at`、`--timeout`、`--interval`、`--max-price`、`--now`、
`--mobile`（本次下单的预留手机号，覆盖配置），以及
`--print-payload`：把要发出去的订单请求体和 `sign` 打出来（手机号打码），不发送。

### 换预留手机号

- **长期换**：改 `data/config.json` 里的 `contactMobile`，之后所有下单都用它。
- **只换这一次**：`node src/cli.ts book --date ... --mobile 13900001111`，配置文件不动。
  注意命令行参数会留在 shell 历史里，介意就改配置文件。
- 这个字段是小程序的「预留手机号」，从抓包只看到它被原样放进订单，没看到服务端校验它
  和账号绑定手机是否一致；换号是否触发风控没有实测。

## 设计上的取舍

- **支付不碰**：`wx.requestPayment` 只能在微信里拉起，脚本最多把订单建出来。
  钱这一步永远是人做的，也就不会出现「脚本扣错钱」。
- **单账号、单进程、串行**：不做并发轰炸、不做代抢转卖；网关本身也限制同一账号同时只能一张建单在处理。
- **默认干跑**：`--confirm` 是显式的第二道闸；金额上限是第三道。
- **有优惠就停**：账户如果还有券/卡优惠，脚本不会替你选，直接提示去小程序下单，
  避免用错券或把实付金额算错。

## 风险（自己权衡）

- 这不是公开 API。用第三方客户端下单违反平台服务条款，账号可能进风控甚至被封。
- 小程序里那个「请滑动确认下单」是纯本地 UI，服务端只校验业务参数和那个 `sign` 头，
  所以脚本能绕过去；但平台一旦加强校验（比如加上设备指纹或服务端滑块票据），这套就失效。
- 抓到的 token 等于账号控制权，`data/credentials.json` 是 0600，别提交、别外传。

## 原理备忘

- 请求：`GET/POST https://h5api.m.taobao.com/h5/{api 全小写}/{v}/2.0/?...`
  - `sign = md5(token & t & appKey & data)`，`token` 取 `c` 里 `_` 之前的部分
  - 业务参数 `data` 的顶层数组/对象要再 `JSON.stringify` 一次（抓包里的双重编码）
  - 令牌失效：响应体带新 `c`，换上重签即可
- 下单额外要求请求头 `sign`：见 `src/orderSign.ts`，口诀是
  `sha256({reserveIds,contactMobile,timestamp,nonce} + "sports-gym-client")`，
  其中 `timestamp`/`nonce` 同时要放进 `data`。
- 场次矩阵 `reserve.matrix.price` 是选场的唯一数据源：`inventory=1` 且
  `inSell=AVALIABLE_FOR_SALE` 才算可订；`20:00-22:00` 这种是 2 小时合并格。
  分页参数只有 `pageNo`/`pageSize`，按场地顺序切块（见上文「矩阵分页读取」）。

## 排障

| 现象 | 处理 |
|---|---|
| `登录态失效` | `node src/cli.ts token` 重新导 |
| `HAR 里没有 h5api 请求` | Proxyman 没对 `h5api.m.taobao.com` 开 SSL 解密，或小程序没发出请求 |
| `还没凑够 N 块场` | 该窗口确实被订完了，看 `matrix` 的输出确认 |
| `下单前置校验没通过` | 看 `notPassMsg`，通常是限购或账号状态 |
| 建单报错 | 先用 `--now` 干跑确认选场；再把 `--verbose` 打开看接口返回 |

## 目录

```
src/mtop.ts      MTOP 客户端（签名、c 续期、双重编码）
src/api.ts       业务接口封装
src/select.ts    选场策略（窗口/场地优先级/连时段）
src/orderSign.ts 下单 sign
src/orderPayload.ts 订单请求体（字段顺序对齐抓包）
src/token.ts     从 Proxyman HAR 取登录态
src/cli.ts       命令行
src/server.ts    本地服务（HTTP + 静态页）
src/domain.ts    CLI 与网页共用的选场/建单流程
public/          网页（index.html / app.js / style.css）
data/            配置与凭证（已 gitignore）
```
