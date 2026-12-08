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
- `release.daysBefore`：普通账户 2 天、会员窗口 7 天，按你的账号改
- `maxPrice`：金额上限（分），超了直接放弃

### 3. 抢场

```bash
# 12-19 的场，12-17 07:00 开售，提前挂上（会等到点再发请求）
node src/cli.ts book --date 2026-12-19 --confirm

# 只想看看会选哪些格、多少钱
node src/cli.ts book --date 2026-12-19 --now

# 临时改策略
node src/cli.ts book --date 2026-12-19 --window 20:00-22:00 --courts B7 --courts-needed 1 --confirm
```

不加 `--confirm` 永远是干跑。加了之后流程是：
场次校验 → 下单前置校验 → 查优惠 → 建单，**不会**调用任何支付接口。

建单成功后打印订单号和 15 分钟支付倒计时；到小程序「我的 → 场馆订单」付款即可，
不付会自动取消，不产生费用。

## 网页界面

```bash
npm run serve          # 默认 http://127.0.0.1:8790
```

![控制台](docs/screenshot.png)

- 顶部：场馆、登录态年龄、最近一次探活；「夜间 / 白昼 / 热力」切换配色（记在浏览器本地，热力按价格给可订格分档着色）
- 日期条：7 天的可订格数与最低价，点开看场次矩阵（¥ 可订、已订、未开售）
- 抢场：窗口、场地优先级、块数、预留手机号；「试算」只读，「下单」建未支付单
- 定时抢场：挂任务到服务端，到点自己跑，页面关掉也不影响；带倒计时和逐条日志
- 最近订单：点「查状态」实时读订单（列表里显示的是建单时状态）
- 建单后页面会给 15 分钟倒计时，并提供「取消这张单」

服务只监听 `127.0.0.1`，POST 会校验 `Origin`，不对外网开放。要手机上同局域网看，
自己改 `HOST` 之前想清楚：这个端口能下单、能退款。

### 定时抢场怎么跑

页面「定时抢场」里填目标日期、窗口、场地、提前几天和开售时刻，勾「到点自动建单」再点「挂任务」。

- 任务在**服务端**执行（`src/scheduler.ts`），不依赖浏览器：到点前静默等待，开售前 1.5 秒起按 300ms
  轮询场次矩阵，凑够块数就校验、建单，最后把订单号写进日志。
- 登录态在开抢前一刻才读：任务可以早早挂上，开售前重新 `npm run token` 即可，不用重挂。
- 开售前 5 分钟预检一次登录态，失效就弹 macOS 通知并每 30 秒重试，留时间重新抓 token。
- 开抢后查询超时、限流会退避重试；校验时场被别人抢走会重新选场；**建单请求一旦发出，出任何错
  都不重试**（可能已经建单），任务停在「失败」并通知你去小程序核对。
- 任务落盘在 `data/tasks.json`，服务重启后会按开售时刻重新挂上；重启时已错过开抢窗口的、或者正卡在
  建单那一步的任务直接标「失败」，不会重跑。已结束的任务可以点「移除」。
- 等待中、轮询中的任务点「取消」立刻生效；建单请求发出后就不能取消了。
- 不勾「到点自动建单」就是只探路：到点照样抢，命中后只记录不下单，适合先验证开售时间和命中率。
- 金额上限、块数凑不够、登录态过期都会让任务停在「失败」并写清原因，不会硬着头皮下单。

## 命令

| 命令 | 作用 |
|---|---|
| `doctor` | 配置、登录态、场馆、最近 7 天可订情况 |
| `token` | 从 Proxyman / HAR 刷新登录态 |
| `matrix --date` | 打印场次矩阵（`¥` 可订、`×` 已订、`·` 无此时段） |
| `book --date [--confirm]` | 选场并建单；默认干跑 |
| `order --id` | 查订单状态与子订单 |
| `cancel --id` | 取消未支付订单，立刻释放场次 |
| `count` | 「我的」页各状态订单数 |
| `token-watch` | 每 5 分钟探活一次登录态，记录到 `data/token-life.log`，失效时通知 |
| `serve` | 起本地网页服务，浏览器打开 `http://127.0.0.1:8790` |

`book` 还支持 `--days-before`、`--at`、`--timeout`、`--interval`、`--max-price`、`--now`、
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
- **单账号、单进程、串行**：不做多账号、不做并发轰炸、不做代抢转卖。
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
