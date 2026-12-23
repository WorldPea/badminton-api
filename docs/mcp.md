# 用 MCP 助手查询外部只读工具

MCP 助手让模型从一台可信 MCP 服务器的白名单里选一个只读工具，调用后把文本结果显示在通用聊天页。它默认关闭，启动服务和加载模块时都不联网，用户向它提问时才建立会话。

本文介绍连接外部工具的 MCP 客户端。要让本机其他助手查询场馆、预约规则和库存，见独立的[只读 MCP 服务](mcp-server.md)。

## 开启

1. 在项目根目录创建 `mcp.local.json`，并用 `chmod 600 mcp.local.json` 限制读取权限。该文件已加入 Git 忽略列表，不要分享。
2. 在 `modules.local.json` 里把 `mcp` 设为 `true`，保留原来要用的模块。没有这个文件时，新建后要同时写上 `"badminton": true`，否则订场和已有预约任务会停用，见[模块开关](modules.md)。
3. 重启服务。以后只改 `mcp.local.json` 时不用重启，下次提问生效。

```json
{
  "url": "https://mcp.example.com/mcp",
  "bearerToken": "replace-with-read-only-token",
  "allowedTools": [
    { "name": "get_weather", "description": "查询城市天气，city 为城市名，days 为 1 到 7 的天数" }
  ]
}
```

| 字段 | 要求 |
|---|---|
| `url` | 完整的 MCP 端点。远程地址须用 HTTPS，`localhost`、`127.0.0.1` 和 `[::1]` 可用 HTTP。不能包含账号、查询参数或锚点 |
| `bearerToken` | 可选，以 `Authorization: Bearer` 发送。不需要认证时省略 |
| `allowedTools` | 1 到 20 个工具，不支持通配符 |
| `name` | 与远端完全一致，区分大小写。限字母、数字、下划线和连字符，最长 64 个字符，不能用 `askUser` |
| `description` | 发给模型的说明，最长 200 字。远端的工具和参数说明不会采用，参数含义要写在这里 |

有多余字段或任何一项不合格时，整份配置都不生效，页面提示联系管理员。网页和模型不能查看配置，也不能指定服务器。模型使用[服务端模型配置](../README.md#订场助手)，[多模型配置](models.md)中的模块标识是 `mcp`。

## 哪些工具能用

一个工具必须同时满足以下条件，否则不会提供给模型：

- 名称在 `allowedTools` 中，且远端清单里只出现一次。
- 远端声明了 `readOnlyHint: true`，且省略 `destructiveHint` 或明确设为 `false`。
- 没有要求以异步任务方式执行（`taskSupport: "required"`）。
- 输入是对象，字段不超过 20 个，类型为 `string`、`number`、`integer` 或 `boolean`。

支持必填项、字符串和数字的枚举、字符串长度，以及数字的最大最小值。字符串最长 500 字。数组、嵌套对象、可空类型、`pattern`、`format`、`$ref`、`anyOf` 等都不支持，任一字段用到时整个工具不可用。

调用前会在本地再次校验参数，缺少必填项、类型或范围不符、出现多余字段时直接报错，不会请求工具。

**只读声明由远端自己填写，不能证明工具真的只读。** 最终保障是远端权限：为这里单独创建只读账号或凭据，并在远端禁止写入。只接入你信任的服务器。

## 数据会发到哪里

| 接收方 | 内容 |
|---|---|
| 模型服务 | 用户消息、固定提示词、本地工具说明，以及远端定义中的参数名、类型、范围和枚举值 |
| MCP 服务器 | 凭据、工具名和模型填写的参数。参数来自用户消息 |
| 浏览器 | 清理后的文本结果或固定的错误提示 |

工具结果直接返回页面，不会再发给模型。请求历史中的助手内容会替换为固定占位文字。含手机号、长号码或密钥特征的消息会在联网前拦截，其他内容仍可能作为参数发往远端，请勿输入隐私信息。

页面只显示文本内容，最多 4000 字，超出部分截断并注明。图片、音频、资源链接和 `structuredContent` 不显示。控制字符会被移除，结果中出现的 `bearerToken` 和会话标识会替换为 `***`。文本由远端提供，内容是否正确需自行判断。

开启[执行追踪](tracing.md)后只记录工具名、耗时和固定的结果分类。配置、握手或列工具阶段失败时还没有进入通用核心，不产生追踪记录。

## 一次提问的过程

```mermaid
sequenceDiagram
    participant Page as 通用聊天页
    participant Mod as modules/mcp.ts
    participant Ext as 外部 MCP 服务器
    participant LLM as 模型服务

    Page->>Mod: 发送提问（本地先拦截含手机号/密钥特征的消息）
    Mod->>Ext: initialize + notifications/initialized
    Mod->>Ext: tools/list（分页拉取，最多 10 页 / 200 工具）
    Mod->>Mod: 按 allowedTools + readOnlyHint + 简单参数 Schema 筛选
    Mod->>LLM: 提问 + 白名单工具定义（模型只能选 1 个工具或 askUser）
    LLM-->>Mod: 返回 tool_call(name, args)
    Mod->>Mod: 本地二次校验参数（类型、范围、多余字段）
    Mod->>Ext: tools/call（只读调用）
    Ext-->>Mod: 返回文本内容（脱敏 token/会话 ID，截断至 4000 字）
    Mod-->>Page: 纯文本结果直返浏览器（不再回传模型）
    Mod-->>Ext: DELETE 结束会话（无论成败均尝试清理）
```

实现遵循 MCP 2025-11-25 的[传输](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)、[生命周期](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)和[工具](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)规范。

1. 检查消息和本地配置，不合格就停止，不联网。
2. 依次发送 `initialize` 和 `notifications/initialized`，再分页获取 `tools/list`。
3. 筛选工具后请求模型。模型只能选一个查询工具，或选 `askUser` 请用户补充条件。
4. 校验参数，发送一次 `tools/call`，返回文本。
5. 无论成败，都用 `DELETE` 结束已建立的会话。服务器不支持 `DELETE` 时不影响结果。

| 限制 | 数值 |
|---|---|
| 握手和获取工具清单 | 共 10 秒 |
| 选择工具和调用 | 共 30 秒 |
| 取消通知、结束会话 | 各最多 2 秒，失败不影响结果 |
| 单次回复 | 1 MiB，按解压后计算 |
| 工具清单 | 10 页、200 个工具，超出时整体失败 |

重定向、异常状态码、JSON-RPC 错误、`isError: true`、编号不符和没有文本的回复都按失败处理。程序不会自动重试，用户再次提问时会建立新会话。

## 不支持的情况

- 只接受协议版本 `2025-11-25`。服务器协商为其他版本时停止，也不支持旧的 HTTP+SSE 传输和 stdio。
- 支持 `POST` 返回的 JSON 和 SSE。不主动用 `GET` 监听，SSE 中断后也不用 `Last-Event-ID` 续传。服务器若在给出结果前断开连接，本次查询失败。
- 没有声明采样、用户征询等客户端能力。服务器在回复中只能附带通知和 `ping`，发送其他请求时本次查询失败。
- 不支持 OAuth 登录，只能使用固定的 Bearer 凭据。
- 每次提问只调用一个工具，不会组合多个工具的结果。

## 排查

| 页面提示 | 检查内容 |
|---|---|
| 外部工具未配置或配置有误 | `mcp.local.json` 是否存在、JSON 是否正确、各字段是否符合上表 |
| 没有符合要求的只读工具 | 工具名大小写、远端的 `readOnlyHint` 和输入定义 |
| 连接失败或返回异常 | 地址是否为最终地址（不能重定向）、凭据是否有效、协议版本是否一致 |
| 外部工具响应超时 | 服务器负载和网络。远端可能已经执行了这次查询 |
| 外部工具未能完成查询 | 远端返回了 `isError: true`，调整条件或查看远端日志 |

部分工具不合格时，其余工具照常使用。向助手提出无关需求，它会列出当前可用的查询说明。

## 测试

```bash
node --test src/mcp.test.ts
```

[测试](../src/mcp.test.ts)在临时目录使用虚构配置，通过本机 HTTP 模拟 MCP 服务和模型，不读取根目录的本机配置，访问其他地址时会失败。它不能证明某台真实服务器兼容，接入前请先用测试凭据和无害的只读工具验证。
