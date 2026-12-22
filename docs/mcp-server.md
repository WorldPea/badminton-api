# 让本机助手通过 MCP 查询场馆

只读 MCP 服务让同一台电脑上的 Claude Code、Codex 等助手查询场馆、预约规则和库存。它默认关闭，手动启动后只监听 `127.0.0.1`。停止进程即关闭服务。

[网页里的 MCP 助手](mcp.md)负责连接外部工具，使用 `mcp.local.json`。这里的服务端使用 `mcpServer.local.json`，独立于网页、模块开关和任务调度器。无需启动或重启订场服务。

## 开启

1. 在项目根目录新建 `mcpServer.local.json`。只保留需要的工具。用密码管理器生成 32 个随机字节的十六进制字符串，替换示例中的占位值。请用独立密钥，勿填场馆登录凭据或模型密钥。
2. 限制文件的读取权限，例如在 macOS、Linux 上执行 `chmod 600 mcpServer.local.json`。该文件已被 Git 忽略，不要分享。
3. 在项目根目录运行 `node src/mcpServer/server.ts`。看到“只读 MCP 服务已启动”后再连接。按 Ctrl+C 停止。改动服务端配置或更换密钥后，重启这个进程。

```json
{
  "enabled": true,
  "port": 8792,
  "bearerToken": "replace-with-a-random-32-byte-token",
  "tools": ["getStadiumInfo", "getBookingRules", "queryAvailableCourts"]
}
```

| 字段 | 要求 |
|---|---|
| `enabled` | 必须明确写 `true` |
| `port` | 可省略，默认 8792。限 1 到 65535 的整数，避开网页和追踪查看器的 8790、8791 |
| `bearerToken` | 必填，32 到 256 个可见 ASCII 字符，不含空格，拒绝上面的占位值 |
| `tools` | 至少一个已实现的工具，区分大小写，不得重复，不支持通配符 |

缺文件、字段多余、值不合格或带启动参数都会拒绝启动。没有监听地址、跳过认证或跳过暂停时段的开关。请勿通过代理或隧道转发这个端口。

## 可以查什么

| 工具 | 参数 | 返回内容 |
|---|---|---|
| `getStadiumInfo` | `{}` | 场馆名称、地址、工作日和周末营业时间 |
| `getBookingRules` | `{}` | 连续整点、同场与块数要求，默认提前天数、开抢时刻、原价上限和捡漏截止规则。只读本地规则 |
| `queryAvailableCourts` | 必填 `date`，可选 `court`、`startTime` 和 `endTime` | 数据时间、各场地各时段的可订状态和原价（元） |

例如向 `queryAvailableCourts` 传入以下参数。请将日期替换为场馆所在时区从今天起七天内的日期。

```json
{ "date": "2026-12-25", "court": "B7", "startTime": "10:00", "endTime": "12:00" }
```

- 日期用 `YYYY-MM-DD`。场号可选 A1–A10、B1–B7、V1–V3 中的一块，省略时查全部。
- 起止时间用 `HH:mm`，须同时填写或同时省略。限 08:00 到 23:00 之间的正向整点时段。只列出完整落在窗口内的场次。
- “不可订”不说明原因，已被本人或他人预订、尚未开售、已锁定等都这样显示。“—”表示没有该格数据。结果是查询时的快照，不保留场地。

**所有工具只读。** 不提供建单、支付、挂任务、取消、退款或确认草稿。直接调用未开放的工具也会返回“未知工具”。不会返回下单标识、账户、手机号、凭据、通知密钥、卡余额、会员折扣、本人订单、任务、偏好、笔记、会话或追踪记录。

场馆和库存查询使用本机已有登录态，只发送到项目配置所指的场馆接口。进程不启动登录流程、不保存新凭据、不写 `data/`，控制台只显示固定的启动事件。连接的助手可能把查询结果发给自己的模型服务，请只向可信助手开放所需工具。

## 接入本机助手

默认端点是 `http://127.0.0.1:8792/mcp`。以下是两个独立的配置示例。先在启动助手的环境中设置 `BADMINTON_MCP_TOKEN`，值与服务端的 `bearerToken` 一致，不含 `Bearer ` 前缀。例如在项目根目录的 Bash 或 Zsh 里执行以下命令，然后从同一个终端启动助手。

```bash
export BADMINTON_MCP_TOKEN="$(node -p "require('./mcpServer.local.json').bearerToken")"
```

### Claude Code

按 [Claude Code 的 MCP 配置说明](https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcpjson)将下例合并到使用方项目的 `.mcp.json`，保留已有服务器。密钥由环境变量展开。

```json
{
  "mcpServers": {
    "badminton": {
      "type": "http",
      "url": "http://127.0.0.1:8792/mcp",
      "headers": { "Authorization": "Bearer ${BADMINTON_MCP_TOKEN}" }
    }
  }
}
```

### Codex

按 [Codex 的 MCP 配置说明](https://developers.openai.com/codex/mcp/)在 `~/.codex/config.toml` 中增加以下表。

```toml
[mcp_servers.badminton]
url = "http://127.0.0.1:8792/mcp"
bearer_token_env_var = "BADMINTON_MCP_TOKEN"
```

接入后可先问“本机的捡漏默认到什么时候截止？”，指定使用 `getBookingRules`。这一步不访问场馆。

## 查询限制

- 按本机开售配置的时刻和时区，每天从开售前 20 分钟起，到开售后 10 分钟恢复。此间场馆和库存查询统一提示“抢场时段暂停查询”，缓存也暂停使用。开售时刻为 07:00 时，06:40 暂停、07:10 恢复。预约规则仍可查。
- 每次调用都重新读取预约配置。缺少预约配置文件时使用项目默认值，不创建文件。时刻或时区无效时停止查询。
- 场馆详情和库存共用一个上游访问名额。两次请求发起至少相隔 3 秒，忙时直接提示，不排队、不自动重试。相同场馆和日期的库存缓存 30 秒，筛选条件改变也能复用，命中时注明“缓存”和原数据时间。
- 单次请求限 5 秒，请求体最多 16 KiB，场馆响应解压后最多 1 MiB，MCP 响应最多 32 KiB。结果过大时提示缩小范围。断开连接或取消时停止等待。

## 协议和排查

采用 [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)，只在 `/mcp` 收发单条 JSON-RPC 消息。按[初始化协商规则](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)支持 `2025-11-25` 和 `2025-06-18`，其他初始化版本会收到 `2025-11-25`。这两版均使用单条消息。[2025-03-26 要求接收批量消息](https://modelcontextprotocol.io/specification/2025-03-26/basic)，这里不支持。无会话时缺少版本头按该旧版处理。

支持 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call` 和 `notifications/cancelled`。不分配会话，不开 SSE 监听。并发调用请用不同请求编号，取消按在途编号匹配。通知成功返回 202，取消后原调用不再返回工具结果。不支持资源、提示词、采样、stdio 或 OAuth。

| 现象 | 检查内容 |
|---|---|
| 未启用或配置无效 | 确认文件名、字段、密钥和白名单，启动命令不带参数 |
| 监听失败 | 换一个可用端口，同时更新助手端点 |
| 401 或 403 | 核对 Bearer 密钥、环境变量、Host 和端口。Origin 可以省略，提供时必须与本服务同源 |
| 400 | 初始化后每次请求均须带协商好的 `MCP-Protocol-Version`。检查消息格式和版本，不要发送批量消息 |
| 405、406 或 415 | 使用 POST。GET、DELETE 均返回 405。`Accept` 须同时列出 `application/json` 和 `text/event-stream`，`Content-Type` 用 `application/json` |
| 未知工具或参数错误 | 检查白名单、大小写、日期和时段，不传多余字段。新版按[工具规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)以 `isError: true` 报告工具输入错误 |
| 登录状态失效 | 请服务所有者在订场系统单独处理登录，助手无法代为登录 |
| 超时或查询频繁 | 等当前访问完成并检查数据时间，避免连续请求 |

## 测试

```bash
node --test src/mcpServer.test.ts
```

[测试](../src/mcpServer.test.ts)使用临时目录、虚构凭据、本机随机端口和模拟场馆，也用[项目客户端](../src/mcp/client.ts)握手并实际调用三个工具。不会修改本机助手配置或访问真实场馆。
