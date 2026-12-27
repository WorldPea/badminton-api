# badminton-api

零第三方依赖、基于 Node 24 原生 TypeScript 的**本地单用户模块化 Agent 工作台基座**。项目最初是乐动力（阿里体育）羽毛球场馆订场客户端（仓库名沿用 `badminton-api`），现已演进为「通用核心基座 + 可插拔业务模块」架构：

- **通用核心基座（`src/core/`）**：OpenAI Chat Completions 兼容通信（支持 DeepSeek、多模型路由与 SSE 流式输出）、工具注册中心与参数校验（`ToolRegistry`）、状态机工作流引擎（`defineWorkflow`）、一次性显式写操作授权与调用边界隔离（`defineWrite`）、后台任务调度与恢复（`src/core/schedule/`）、脱敏执行追踪（`npm run trace-view`）与离线/真实评测（`npm run eval` / `npm run eval:live`）。
- **可插拔业务模块（`src/modules/`，通过 `modules.local.json` 按需启用）**：
  - **订场模块（`badminton`，默认启用）**：乐动力场馆订场 CLI、本地网页控制台、AI 订场助手、准点狙击 / 捡漏 / 库存监控 / 自动复盘，以及独立只读 MCP 服务（`npm run mcp-server`）。试算不建单，真实建单默认由本人在小程序付款；只有明确授权本次扣卡并给出上限，才允许储值卡自动支付。
  - **本地笔记模块（`knowledge`）**：检索本机 `notes.local/*.md`，匹配内容仅在本地读取并返回浏览器，不将笔记正文发给模型。
  - **外部 MCP 助手（`mcp`）**：只读连接可信外部 MCP 服务器，支持工具发现、白名单参数校验与请求中断。
- **运行环境**：Node 24（`>=22.18`）直接通过类型擦除运行 `.ts`，零构建、零运行时第三方依赖。

## 工作台架构总览

```mermaid
flowchart TB
    subgraph Client["接入入口"]
        Web["本机浏览器（127.0.0.1:8790）"]
        CLI["命令行（src/cli.ts）"]
        LocalAI["Claude Code / Codex 等本机助手"]
    end

    subgraph Entry["服务与模块网关"]
        Server["HTTP 入口 · src/server.ts"]
        ModReg["模块注册表 · modules.local.json"]
        MCPServer["独立只读 MCP 服务 · 127.0.0.1:8792"]
    end

    subgraph Modules["可插拔业务模块（src/modules/）"]
        Badminton["badminton · 订场控制台与订场助手"]
        Knowledge["knowledge · 本地笔记检索（notes.local/）"]
        MCPClient["mcp · 外部只读 MCP 助手（mcp.local.json）"]
    end

    subgraph Core["通用核心基座（src/core/）"]
        Loop["模型循环 / 多模型 / SSE（loop · client · models）"]
        Rules["ToolRegistry · defineWorkflow · defineWrite"]
        Sched["通用任务调度与恢复（core/schedule）"]
        Obs["脱敏追踪与离线评测（trace · eval）"]
    end

    Web --> Server
    Server --> ModReg
    ModReg --> Badminton
    ModReg --> Knowledge
    ModReg --> MCPClient
    Badminton --> Loop
    Badminton --> Rules
    Badminton --> Sched
    Knowledge --> Loop
    Knowledge --> Rules
    MCPClient --> Loop
    MCPClient --> Rules
    CLI --> Badminton
    LocalAI --> MCPServer
    MCPServer -->|只读查场，无交易| Badminton
    Loop -.-> Obs
```

| 能力层 | 入口 / 配置 | 说明 |
|---|---|---|
| 本地网页工作台 | `npm run serve`（`http://127.0.0.1:8790`） | 按 `modules.local.json` 加载已启用模块；默认开启订场控制台与订场助手 |
| 模块开关 | `modules.local.json` | 单独或组合启用 `badminton`、`knowledge`、`mcp`；见 [模块开发](docs/modules.md) |
| 服务端模型配置 | `agent.local.json` | 统一或按模块配置 OpenAI 兼容模型与密钥（网页不可读写）；见 [多模型配置](docs/models.md) |
| 只读 MCP 服务 | `npm run mcp-server`（`mcpServer.local.json`） | 供本机 Claude Code、Codex 只读查询场馆、规则与库存；无交易能力 |
| 评测与追踪 | `npm run eval` / `npm run trace-view` | 离线脚本化场景评测、真实模型预览评测与本机脱敏 Trace 查看器 |

```bash
cd badminton-api
npm run serve          # 启动本地工作台（默认 http://127.0.0.1:8790）
npm test               # 运行离线单测
npm run eval           # 运行离线 Agent 评测
```

---

## 工作台模块与内置助手

### 选择业务模块

不创建 `modules.local.json` 时，服务保持默认订场首页和任务恢复逻辑。启用该文件后，**只有明确设为 `true` 的模块才会加载**；模块名错误、开关非布尔值或全关闭时服务拒绝启动。

```json
{
  "modules": {
    "badminton": true,
    "knowledge": true,
    "mcp": false
  }
}
```

- **停用订场前请先核对等待中和执行中的任务**：停用后该服务进程不再执行或恢复预约任务（历史文件保留，不影响独立 CLI 与监控进程）。
- **本地笔记（`knowledge`）**：将 UTF-8 Markdown 文件放在根目录 `notes.local/`，在笔记助手输入查询词即可。模型只提取关键词，正文仅在本机读取并返回浏览器，不发给模型；详细边界见 [模块开发](docs/modules.md)。

### MCP 助手

工作台同时提供**两个相反方向**的只读 MCP 组件（边界对比图见 [模块开发](docs/modules.md)）：

- **网页内 MCP 助手（Client）**：在 `modules.local.json` 开启 `"mcp": true`，并在 `mcp.local.json` 配置可信远端地址、只读凭据与工具白名单。仅在提问时联网，结果直接以纯文本返回浏览器、不回传模型。详见 [MCP 助手](docs/mcp.md)。
- **独立只读 MCP 服务（Server）**：通过 `mcpServer.local.json` + `npm run mcp-server` 独立监听 `127.0.0.1:8792`，供本机 Claude Code / Codex 查询场馆信息、预约规则与场地库存，无交易与写盘能力。详见 [只读 MCP 服务](docs/mcp-server.md)。

### 订场助手

网页右上角的「订场助手」支持多轮对话、普通问答（流式逐句安全校验）、余场与卡价试算，以及立即订场、定时抢场和捡漏草稿生成；「查看当前任务」快捷按钮直读本地记录，不经模型。

模型由服务端统一管理，网页没有查看或修改配置的接口。在项目根目录创建 `agent.local.json`（已入 `.gitignore`），保存后下一次请求生效：

```json
{
  "baseUrl": "https://api.deepseek.com",
  "model": "deepseek-flash",
  "apiKey": "替换为服务端密钥"
}
```

- **模型兼容**：[DeepSeek 官方接口](https://api-docs.deepseek.com/zh-cn/)填 `https://api.deepseek.com` 与 `deepseek-flash`（强制工具调用时自动关闭思考模式）；其他 OpenAI 兼容服务须支持 `tools`、`tool_choice: "required"` 与 `tool_calls`（普通问答另需 `tool_choice: "auto"`）。远程地址须用 HTTPS，本机 `127.0.0.1` 可省略密钥；三个助手支持[按模块分模型配置](docs/models.md)。
- **安全与调用路径**：
  1. **普通问答与业务分流**：问候、功能和原理问题走普通问答通道，经 `textGuard.ts` 逐句校验后流式显示；涉及查场、订单或预约一律进入工具循环（每轮限选 1 个工具，最多 3 轮）。见 [普通对话与安全边界](docs/hybrid.md)。
  2. **确定性工作流**：例如「查这周六 14–16 点，按 B7、B6、B4 要两块，原价最多 500 元，够就订不够就捡漏」，由程序按库存状态收窄可用工具，模型不能跳过条件或自造库存。见 [确定性工作流](docs/workflow.md) 与 [短期会话](docs/session.md)。
  3. **显式人工授权**：模型处于受限边界内，只能查场与生成待确认草稿，不能建单、挂任务或扣卡；取消任务和退款仅提供预览定位，真正写入必须由用户在卡片上核对勾选提交。见 [交易保护](docs/transaction.md)。
  4. **隐私与偏好**：场馆原始响应、账号、卡号和订单明细不进入模型上下文；常用场地/时段可在 `preferences.local.json` 配置，仅明确说「按老规矩」时生效。见 [个人偏好](docs/preferences.md)。

---

## 订场模块（`badminton`）上手指南

- **目标场馆**：乐动力小程序羽毛球场馆（具体 `stadiumId` 在 `data/config.json` 中配置）
- **协议网关**：阿里 MTOP 网关 `h5api.m.taobao.com`，签名与下单 `sign` 头均已按小程序源码复现

### 1. 导入登录态

接口需要 `x-centre-token`（登录态）和 `c`（MTOP 令牌），通过 Proxyman 导出的 HAR 提取并写入 `data/credentials.json`（权限 `0600`）：

```bash
# 微信打开乐动力小程序点一下（Proxyman 需对 h5api.m.taobao.com 开启 SSL 解密）
node src/cli.ts token

# 系统代理停在其他代理（如 Clash 7890）时，用 --proxy 一键切换 9090 → 抓取 → 自动还原
node src/cli.ts token --proxy

# 也支持导入本地 HAR 文件
node src/cli.ts token --from-har ~/Downloads/xxx.har
```

- `c`（MTOP 令牌）：失效时网关会在响应中下发新 `c`，只读请求自动重签一次；建单、扣卡、退款、关单等写操作绝不自动重发。
- `x-centre-token`（登录态）：不透明令牌，实测可稳定存活 4 小时以上（此前 1.5 小时误判系小程序更新静默重登顶掉旧 token），详见 [静默登录研究](docs/research/silent-login.md)。小程序内主动退出或新登录都会使旧 token 失效，开抢前建议用 `node src/cli.ts doctor` 核对，失效时重抓即可（已挂任务开抢前会自动读取新凭据，无需重挂）。

### 2. 填配置

首次运行会自动生成 `data/config.json`：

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

- `windows` / `courts` / `courtsNeeded`：按窗口顺序优先凑足指定块数，同场连续不拼场。
- `release.daysBefore`：普通账户 2 天（T+2）、VIP 会员 6 天（T+6）。
- `maxPrice`：原价上限（单位：分），超限直接放弃。
- `restoreProxy`（可选）：如 `"127.0.0.1:7890"`，`token --proxy` 抓完后恢复到的日常代理。
- `cardPay`（可选）：开启储值卡总开关；真正扣卡仍需网页本次勾选并填扣款上限，或 CLI 显式传 `--confirm --card-max <元>`。
- `serverChanKey`（可选）：[Server酱](https://sct.ftqq.com/) SendKey，推送抢场结果与登录态失效通知到微信。

### 3. 命令行与网页控制台

**同一份数据只允许一个建单执行者。** 启用订场的网页服务运行期间，请在网页提交。独立的 `book --confirm` 会拒绝执行，查场和试算照常可用。升级时先停旧版，避免旧版绕过新保护。

异常退出后先运行 `node src/reviewExecution.ts` 离线核对。不要直接删除执行标记。复核方法见[异常退出后的核对](docs/scheduler.md#异常退出后的核对)。

```bash
node src/cli.ts doctor                             # 体检：配置、登录态、场馆与 7 天余场
node src/cli.ts matrix --date 2026-12-10           # 打印场次矩阵
node src/cli.ts book --date 2026-12-19 --now       # 干跑试算，不建单
node src/cli.ts book --date 2026-12-19 --confirm   # 定时等待开售并建单（加 --fast 开启极速模式）
```

启动本地网页控制台（默认只监听 `127.0.0.1:8790` 并校验 POST `Origin`）：

```bash
npm run serve
```

![控制台](docs/screenshot.png)

| 运行模式 | 说明 | 核心规则与安全边界 |
|---|---|---|
| **即时订场 / 试算** | 点选场次矩阵格或填右侧表单 | 试算只读；真实建单复查库存与同日互斥，默认待小程序自付 |
| **定时抢场 / 准点狙击** | 服务端托管到点开抢，关页面不影响 | T−5m 预检登录态；极速模式按服务器时间准点备单直打，遇超时/结果未知绝不重试 |
| **捡漏** | 立即低频抖动轮询退订场次直至截止 | 默认按退款阶梯自动算截止线；登录态失效时暂停等待恢复不直接结束 |
| **最近订单** | 打开自动同步实时状态、建单来源与倒计时 | 未付单可关单，已付单先查可退金额并二次确认后原路退款 |
| **开售前库存监控** | `node src/preopen.ts <日期...>` 独立采集 | 纯只读，每 15 分钟记录全馆 10–18 点逐小时库存到 `data/preopen/`，避开开售窗口 |
| **自动复盘** | 后台任务自动写入 `data/replays/` | 输出脱敏 `.jsonl` 事件明细与中文 `.md` 报告，不写令牌、手机号、卡号与原始订单号 |

> 挂定时抢场 / 捡漏过夜请使用 macOS `launchd` 托管，不要放在普通终端或 AI 会话窗口里运行。完整调度与恢复机制见 [任务调度（含泳道图）](docs/scheduler.md)。

<details>
<summary>展开：后台常驻托管（macOS launchd 完整配置与命令）</summary>

在 `~/Library/LaunchAgents/` 放两份 plist 配置（`node` 须填 `which node` 的绝对路径）：

`com.badminton-api.server.plist`（订场服务，退出 10 秒内自动拉起）：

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

`com.badminton-api.token-watch.plist`（登录态探活）：`Label` 改为 `com.badminton-api.token-watch`，`ProgramArguments` 改为 `node src/tokenWatch.ts --interval 300 --max-hours 168`，**去掉 `KeepAlive`**（失效后主动通知并退出，避免重复弹窗）。

```bash
# 启用（先停掉手动起的服务）
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.badminton-api.server.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.badminton-api.token-watch.plist

# 查看状态与日志
launchctl list | grep badminton
tail -f /tmp/badminton-server.log

# 改完代码重启（任务自动从 data/tasks.json 恢复）
launchctl kickstart -k gui/$(id -u)/com.badminton-api.server

# 停用
launchctl bootout gui/$(id -u)/com.badminton-api.server
launchctl bootout gui/$(id -u)/com.badminton-api.token-watch
```

注意：合盖或系统休眠时任务不会运行，过夜请保持接电且不休眠。

</details>

<details>
<summary>展开：准点狙击、周末多时段、捡漏与矩阵分页细则</summary>

- **准点狙击（`src/snipe.ts`）**：单场、周末优先两块或指定组合的极速任务（距离开售 >2 分钟）自动走准点路径，全程走复用 HTTP/2 长连接（`src/transport.ts`）并按服务器时间校时（`mtop.common.gettimestamp` 12+4 次采样），完整泳道时序见 [任务调度](docs/scheduler.md#准点狙击时序泳道图)。
  - **为什么串行不并发**：同账号同一时刻仅允许 1 笔在途建单，并发第二笔会返回 `FAIL_BIZ_ACTION_TOO_FREQUENT`；过早发出的拒单也会占住 150–200ms 名额；建单成功后有 5 秒以上冷却（`FAIL_BIZ_ORDER_CREATE_RATE_LIMIT`）。
  - **开售后 15 秒预取（`src/prefetch.ts`）**：建单请求体写完后用独立连接异步预取最新库存（间隔 ≥600ms、最多 25 次），遇明确无库存/锁失败时直接消费合格快照重选补发，避免等下一轮轮询。
- **周末多时段与指定组合**：支持周末四时段（14–16、10–12、12–14、16–18，B 区优先于 A 区）、勾选「优先两块（可回退单场，单场限额自动减半）」、以及开售前 5 分钟前通过 `replaceId` 升级为 `choices` 整单组合列表；服务进程内按账号+日期做互斥保护。
- **捡漏截止与分页**：默认按退款阶梯（≥24h 全退、≥12h 70%、≥6h 50%）计算截止线；轮询首轮拉整页建索引，后续仅按目标场地合并为 1–2 个分页并发拉取（缺场地时自动退回整页重建索引）。

</details>

<details>
<summary>展开：为什么用 TypeScript 与 MTOP 签名原理备忘</summary>

- **为什么选择 TypeScript + Node 24**：下单 `sign` 头是 `SHA256(JSON.stringify({ reserveIds, contactMobile, timestamp, nonce }) + 'sports-gym-client')`，字段顺序与 JSON 序列化字节敏感；直接用 Node 24 原生执行 `.ts` 既与小程序 JS 行为天然一致，又零构建、零外部依赖。
- **MTOP 通用签名**：请求 `https://h5api.m.taobao.com/h5/{api 全小写}/{v}/2.0/?...`，`sign = md5(token & t & appKey & data)`（`token` 取 `c` 中 `_` 之前的部分），`data` 顶层对象/数组需双重 JSON 编码。
- **可订判定**：`reserve.matrix.price` 中 `inventory=1` 且 `inSell=AVALIABLE_FOR_SALE` 才可订，`20:00-22:00` 为 2 小时合并格。

</details>

---

## 常用命令速查

| 命令 | 作用 |
|---|---|
| `npm run serve` | 启动本地工作台网页服务（`http://127.0.0.1:8790`） |
| `npm run doctor` | 体检：配置、登录态、场馆与最近 7 天余场 |
| `npm run token` | 从 Proxyman / HAR 刷新登录态（支持 `--proxy` / `--from-har`） |
| `npm run matrix -- --date YYYY-MM-DD` | 打印场次矩阵（`¥` 可订、`×` 已订、`·` 无此时段） |
| `npm run book -- --date YYYY-MM-DD [--confirm] [--fast]` | 选场并建单；不加 `--confirm` 永远干跑，`--mobile 13900001111` 可临时覆盖手机号 |
| `npm run order -- --id <订单号>` | 查询订单与子单状态 |
| `npm run cancel -- --id <订单号>` | 关闭未付单；已付单先预览，退款须逐笔追加 `--refund <子单号>:<金额分>`，见 [交易保护](docs/transaction.md) |
| `npm run count` | 查看各状态订单数 |
| `npm run token-watch` | 每 5 分钟探活登录态并写入 `data/token-life.log`，失效通知 |
| `npm run mcp-server` | 启动独立的本机只读 MCP 服务（`127.0.0.1:8792`） |
| `npm run trace-view` | 启动本机脱敏执行追踪查看器（`127.0.0.1:8791`） |
| `npm run eval` / `npm run eval:live` | 运行离线 Agent 评测 / 真实模型评测（默认只预览不联网） |

> `book` 另支持 `--days-before`、`--at`、`--timeout`、`--interval`、`--max-price`、`--now`、`--card-max`、`--print-payload`（预览请求体时隐藏手机号与签名）。

`serve`、`doctor` 和 `book` 会显示启动时的运行版本与 Node 版本。普通建单日志和通知仅显示订单尾号。`matrix --json` 保留本人订单的字段结构和已知状态，隐藏单号等明细。已付款订单的退款预览仍显示核对退款所需的子单号，请勿对外转发。

## 打包分发

`bash scripts/pack.sh` 会在 `dist/` 生成跨平台（macOS / Windows）源码压缩包，内含运行文件、启动/导登录脚本（`packaging/`）、上手说明（`packaging/README.md` → `README.md`）与本手册（`MANUAL.md`，自动移除截图行）。

- 默认包严格排除 `data/`、`*.local.json`、`notes.local/`、`handoff/`、`docs/` 与测试，并内置防泄露硬检查（拦截手机号、密钥、订单号、本机路径）。
- 使用 `node scripts/verify-package.mjs <刚生成的默认包路径>` 核对文件清单、内容和版本。脚本在临时目录解压，用随机本机端口验证首页和静态资源。打包只收录 Git 已跟踪的运行文件。
- `bash scripts/pack.sh --full` 额外包含 `data/`、`docs/` 与测试（`handoff/` 与 `*.local.json` 仍排除），并自动将包内副本中等待中的任务标为已取消，**仅限发给绝对信任的人**。

## 设计取舍与风险提示

- **设计取舍**：建单与扣卡独立确认、原价与卡价分别限额；默认干跑（`--confirm` 为无参开关）；同日同账号串行建单，支付只发一次，结果不明时先查原单绝不重发。
- **使用风险**：非公开 API 违反平台服务条款，存在风控或封号风险；若平台加强设备指纹或服务端滑块票据校验，协议可能失效。`data/credentials.json`（`0600`）等同账号控制权，切勿提交或外传。

## 排障速查

| 现象 | 处理 |
|---|---|
| `登录态失效` | 执行 `node src/cli.ts token` 或 `token --proxy` 重新抓取 |
| `HAR 里没有 h5api 请求` | 确认 Proxyman 已对 `h5api.m.taobao.com` 开启 SSL 解密并在小程序里切页触发请求 |
| `还没凑够 N 块场` | 目标窗口确实无足够连场，用 `matrix` 确认实时余场 |
| `下单前置校验没通过` | 查看 `notPassMsg`，常见原因为限购或账号状态异常 |
| 建单报错 | 先用 `--now` 干跑核对选场，再加 `--verbose` 查看接口原始报错 |

---

## 文档导航地图

### 通用基座与模块扩展

| 主题 | 文档 | 代码入口 |
|---|---|---|
| 系统总体分层与调用链路（含分层架构图） | [项目架构](docs/architecture.md) | `src/server.ts`、`src/core/` |
| 模块开关、隔离边界与通用基座 API（含双向 MCP 边界图） | [模块开发](docs/modules.md) | `src/modules.ts`、`src/core/index.ts` |
| 统一模型与按模块多模型配置 | [多模型配置](docs/models.md) | `src/core/models.ts` |
| 网页内外部只读 MCP 客户端（含调用时序图） | [MCP 助手](docs/mcp.md) | `src/mcp/`、`src/modules/mcp.ts` |
| 供本机 Claude Code / Codex 查询的只读 MCP 服务端 | [只读 MCP 服务](docs/mcp-server.md) | `src/mcpServer/` |

### Agent 对话与安全机制

| 主题 | 文档 | 代码入口 |
|---|---|---|
| 订场助手两轮 Function Calling 指南（含调用时序图） | [订场助手](docs/agent.md) | `src/modules/badminton/agent/` |
| 确定性工作流与工具收敛规则（含状态机图） | [确定性工作流](docs/workflow.md) | `src/core/workflow.ts`、`policy.ts` |
| 普通问答分流、SSE 逐句放出与文字安全守卫（含流程图） | [普通对话与安全边界](docs/hybrid.md) | `conversation.ts`、`textGuard.ts` |
| 短期会话与跨轮草稿增量修改 | [短期会话](docs/session.md) | `src/core/session.ts`、`agent/session.ts` |
| 常用场地/时段偏好配置 | [个人偏好](docs/preferences.md) | `preferences.ts` |

### 订场、调度与交易保护

| 主题 | 文档 | 代码入口 |
|---|---|---|
| 选场算法、连续时段与金额单位 | [选场和金额单位](docs/booking.md) | `src/select.ts`、`src/domain.ts` |
| 后台调度、任务恢复与准点狙击（含狙击泳道图） | [任务调度](docs/scheduler.md) | `src/core/schedule/`、`scheduler.ts`、`snipe.ts` |
| 一次性显式授权、限额与结果未知保护（含授权泳道图） | [交易保护](docs/transaction.md) | `src/core/permission.ts`、`domain.ts` |
| 小程序登录态寿命与静默登录机制研究 | [静默登录研究](docs/research/silent-login.md) | `src/token.ts`、`src/tokenWatch.ts` |

### 测试、追踪与评测

| 主题 | 文档 | 代码入口 |
|---|---|---|
| 离线单测与重构验证 | [测试指南](docs/testing.md) | `src/*.test.ts` |
| 脱敏执行追踪与本地查看器 | [执行追踪](docs/tracing.md) | `src/core/trace.ts`、`src/trace/` |
| 离线脚本化场景评测 | [离线评测](docs/evals.md) | `src/eval/` |
| 真实模型预览与联调评测 | [真实评测](docs/evals-live.md) | `src/eval/live/` |

> 本地私有配置与数据（`data/`、`notes.local/`、`handoff/`、`*.local.json`）均已加入 `.gitignore`，不纳入版本控制。
