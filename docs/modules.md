# 在同一个服务中启用不同业务

模块开关决定服务启动时加载哪些业务。模型只在当前业务提供的工具里选择，不能通过提示词激活其他模块。配置由本机维护，网页不能修改。

## 模块隔离与 MCP 双向边界

```mermaid
flowchart LR
    subgraph Browser["本机浏览器（127.0.0.1:8790）"]
        UI["订场控制台 / 通用聊天页"]
    end

    subgraph Server["工作台服务（modules.local.json 控制加载）"]
        Router["modules.ts 按模块隔离工具与路由"]
        M1["badminton · 订场模块"]
        M2["knowledge · 笔记模块"]
        M3["mcp · 外部 MCP 助手（Client）"]
        Core["src/core/ · 通用模型循环与授权"]
    end

    subgraph LocalRes["本机资源"]
        Notes["notes.local/*.md（直读不发给模型）"]
        Data["data/（配置、凭据、任务、复盘）"]
    end

    subgraph External["外部服务"]
        LLM["模型服务（agent.local.json）"]
        Venue["场馆 MTOP 接口"]
        ExtMCP["外部只读 MCP 服务器（mcp.local.json）"]
    end

    subgraph StandaloneMCP["独立只读 MCP 服务（127.0.0.1:8792）"]
        ExtClient["Claude Code / Codex 等本机助手"]
        MCPServer["mcpServer/server.ts（mcpServer.local.json）"]
    end

    UI --> Router
    Router --> M1
    Router --> M2
    Router --> M3
    M1 --> Core
    M2 --> Core
    M3 --> Core
    Core <--> LLM
    M1 --> Data
    M1 --> Venue
    M2 -->|只读检索并直返浏览器| Notes
    M3 -->|白名单只读 tools/call| ExtMCP
    ExtClient -->|Bearer + 3 个只读工具| MCPServer
    MCPServer -->|只读查场，不写 data/| Venue
```

## 常用启动方式

在项目根目录使用 `modules.local.json`。下表给出完整文件内容。修改开关后需要重启服务。

| 目标 | 文件内容 | 首页 |
|---|---|---|
| 仅使用原订场系统 | 不创建文件，或 `{"modules":{"badminton":true}}` | 订场页面 |
| 同时使用订场和笔记 | `{"modules":{"badminton":true,"knowledge":true}}` | 订场页面，可进入笔记助手 |
| 仅使用笔记 | `{"modules":{"badminton":false,"knowledge":true}}` | 通用聊天页面 |
| 同时使用三种助手 | `{"modules":{"badminton":true,"knowledge":true,"mcp":true}}` | 订场页面，可进入两个通用助手 |
| 仅查询外部工具 | `{"modules":{"mcp":true}}` | MCP 助手 |

有配置文件时只启用明确打开的模块，错误配置会阻止启动。切换前先确认没有需要继续执行的预约。停用订场后，原有任务不会在该进程运行，任务文件仍在原处。重新启用后仍按原有的[任务恢复规则](scheduler.md)处理。独立运行的 CLI、登录态探测和监控进程不在这个开关的控制范围内。

## 笔记助手如何查找内容

在根目录创建 `notes.local/`，将要检索的 UTF-8 Markdown 文件直接放在该目录。仅检索直属的 `.md` 普通文件，跳过符号链接和超过 256 KiB 的文件。关键词最多 80 字，最多展示 5 篇，每篇截取至多 120 字的正文。不要把模型配置、订单数据或登录凭据放在这里。笔记目录和模块配置已加入 Git 忽略列表。

以「搜索向量检索」为例。页面发送本条提问，模型选择 `searchNotes` 并给出关键词。服务端在本地匹配笔记，再将命中片段以纯文本返回页面。文件路径和正文不作为工具结果发送给模型，下一次提问也不会自动携带上一次的片段。查询需要可用的 [服务端模型配置](../README.md#订场助手)。

## MCP 助手如何查询外部工具

先按 [MCP 配置](mcp.md) 设置服务端地址和白名单。用户在 MCP 页面发送消息后，[模块](../src/modules/mcp.ts)才建立会话，筛选工具并校验模型选择的参数。外部结果只发给页面。连接器不依赖订场或笔记业务，也不会把本项目的工具发布为 MCP 服务。

## 请求路径

1. [模块注册表](../src/modules.ts) 先检查全部开关，再动态导入启用的工厂。配置中不能传入脚本路径。
2. [HTTP 入口](../src/server.ts) 只公开已启用的模块。网页通过 `GET /api/modules` 获取名称、标识和可选的专用页面地址。
3. `POST /api/agent?module=knowledge` 选择笔记助手。请求体沿用 `{"messages":[{"role":"user","content":"查找向量检索"}]}`。不指定模块时优先使用已启用的订场助手，否则使用第一个启用的模块。
4. [通用核心](../src/core/index.ts) 处理模型协议、对话历史、工具白名单和轮次限制。每次调用使用独立的工具循环。订场另用 [短期会话](session.md) 维护跨请求草稿，笔记与 MCP 页面仅发送当前问题。

## 流式返回

`POST /api/agent` 的请求头 `Accept` 明确写有 `text/event-stream` 时返回 SSE，`*/*` 不算。请求体、会话请求头和来源校验不变。每个事件由 `event` 和一行 JSON 的 `data` 组成：

| 事件 | `data` | 说明 |
|---|---|---|
| `progress` | `{"stage":"model"}` | 处理阶段：`accepted` 已收到、`model` 等待模型、`inventory` 查场次、`quote` 查卡价 |
| `delta` | `{"text":"…"}` | 新增的文字，只有订场助手的普通问答会发 |
| `result` | 与 JSON 接口的正文逐字节相同 | 唯一可信的结果，页面用它替换已显示的文字 |
| `error` | `{"error":"…","status":400}` | 提示和状态码与 JSON 接口相同 |

一次请求以 `result` 或 `error` 结尾。没有收到其中之一就断开，说明结果不完整，不能使用已收到的文字。用户停止时直接结束，两者都不发。来源、模块或请求格式不对时，还没有开始流式返回，仍是普通的 JSON 错误。

模块的 `reply(messages, sessionId, live)` 可以使用第三个参数，也可以忽略：

- `live.signal` 在连接断开时触发，之后不应再查询或写入会话。
- `live.progress(stage)` 报告阶段，只能用上表的固定名称。
- `live.delta(text)` 发出文字，只能传入已经通过安全检查的内容。

笔记和 MCP 模块只发送 `accepted` 和最终结果。点「停止」或断开连接时，`live.signal` 会中断模型请求。MCP 握手、列工具和调用工具也接收中断信号，按协议尝试取消在途请求并关闭会话。远端是否已经处理请求取决于服务端。

## 如何添加新业务

参照 [笔记模块](../src/modules/knowledge.ts) 实现一个工厂，并在 [模块注册表](../src/modules.ts) 的 `factories` 增加一个惰性导入项。

- 用独立的 `id` 和 `name` 标识模块。返回 `{ action: 'text', text }` 的模块可以复用通用聊天页。需要专用交互时再提供 `page`、公开资源清单 `assets` 和对应的路由。
- 每个模块建自己的 `ToolRegistry`，声明工具和处理函数，只向 `context` 注入需要的能力。流程不止一步时用 `defineWorkflow()` 决定每步开放哪些工具。
- 会改变外部或本机状态的操作用 `defineWrite()` 声明，由接收用户提交的路由授权并执行，不能做成模型工具。
- 按模块固定的标识调用 `loadAgentSettings(id)`，可单独指定[模型配置](models.md)。启动时会登记所有已注册模块，用来拒绝映射中的拼写错误。
- 每次请求新建会话。需要继续推理时返回 `feedback`，只包含可发送给模型的摘要。需要在本地显示结果时返回 `reply` 并结束循环。
- 新增独立测试，覆盖只启用新业务和多个业务同时启用。确认未启用业务的工具、路由和后台任务均不可用。

当前实现面向本机单用户。模块开关只做功能隔离，不能代替面向多用户的身份认证和数据授权。

## 通用基座接口

以下接口都从 [core/index.ts](../src/core/index.ts) 导出，不依赖任何业务。

### 工具注册中心

```ts
new ToolRegistry<Context, Result, Name>(module: string, specs: ToolSpec[], rejected?: string)
registry.names(level?: 'read' | 'confirm'): Name[]
registry.session(context, open?: () => Iterable<Name>): {
  tools(): FunctionTool[];                    // 开始新的一轮，返回发给模型的定义
  execute({ name, args }, signal): Promise<Result>;  // 执行本轮的一次调用
}
```

`ToolSpec` 包含 `name`、`level`、`description`、`parameters`、`run`，以及可选的 `invalid`。`level` 为 `read` 时只读取信息，为 `confirm` 时只生成待人工确认的草稿。说明和参数可以写成 `context` 的函数，按轮次变化。

- 重名、写操作级别在创建时报错。注册后不能增删，不同实例互相看不到对方的工具。
- 每次 `tools()` 只放行一次 `execute()`。未注册、本轮未开放、重复执行和多余参数都抛出 `ToolRejectedError`，`reason` 分别为 `unknown`、`closed`、`closed` 和 `arguments`。
- 缺少参数或取值不合规时不执行 `run`。提供了 `invalid` 就用它返回追问，否则同样拒绝。
- 参数支持字符串、数字、整数、布尔值和数组，约束限于枚举、长度和范围。声明了其他约束时报错，不会忽略。
- `tools()` 返回的是副本，改动它不影响校验和其他会话。调用 `tools()` 会先关闭上一轮，本次报错时没有工具可以执行。

### 写操作授权

```ts
const operation = defineWrite({ name, rules, run: (input, granted) => output });
const permit = operation.authorize(claims);   // 缺项或限额越界时抛错
operation.execute(permit, input);             // 只能用一次
```

`rules` 的每一项可以写 `required`（必须授权）、`needs`（前置项）、`limit`（必须带限额）、`within`（限额不超过哪一项）和 `denied`（拒绝时的提示）。被引用的前置项要写在前面。`claims` 必须逐项写明，未授权写 `false`。限额是正整数，写成函数时，确认前置项有效后才计算。从原型继承的项不算授权。用法见[交易保护](transaction.md#授权怎样表达)。

**`authorize()` 和 `execute()` 只能写在接收用户提交的入口里。** 模型触发的工具和文字答复在受限范围内执行，调用这两个方法会报错，工具返回的可等待对象也在范围内等待完。但这层拦截只认调用从哪里发起，管不到由外部触发的回调。

- 工具里注册的事件监听器、消息订阅或共用队列的回调，由外部事件触发时不在受限范围内。没有报错不代表用户已经同意。
- 需要桥接外部事件时，在注册监听器时用 `AsyncResource.bind(回调)` 绑定当前范围，并让工具等待处理结果。回调里只读取数据或生成草稿，不调用写操作。

### 工作流引擎

```ts
const workflow = defineWorkflow<State, Step, Tool>({ start, steps, allow });
workflow.step(state);          // 当前步骤
workflow.tools(state);         // 本步允许的工具
workflow.allows(tool, state);
```

每一步写 `tools` 和可选的 `next`，各步共用的限制写在 `allow`。步骤有环或不存在时报错。订场的例子见[工作流](workflow.md#步骤怎样定义)。

### 放在一起

```ts
type State = { found?: number };
const tools = new ToolRegistry<State, { reply: string } | { feedback: { found: number } }, 'find' | 'show'>('demo', [
  { name: 'find', level: 'read', description: '按关键词查找',
    parameters: { type: 'object', properties: { word: { type: 'string', maxLength: 20 } }, required: ['word'], additionalProperties: false },
    run: ({ args }, state) => {
      state.found = String(args.word).length;
      return { feedback: { found: state.found } };
    },
    invalid: () => ({ reply: '请给出 20 字以内的关键词。' }) },
  { name: 'show', level: 'read', description: '展示结果',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    run: (_call, state) => ({ reply: `找到 ${state.found} 条` }) },
]);
const workflow = defineWorkflow<State, 'search' | 'done', 'find' | 'show'>({
  start: 'search',
  steps: { search: { tools: ['find'], next: ({ found }) => found === undefined ? undefined : 'done' }, done: { tools: ['show'] } },
});

const state: State = {};
await runAgent<string>(settings, messages, { instructions, ...tools.session(state, () => workflow.tools(state)) });
```

对外提供只读工具时不需要 `runAgent()`。用 `registry.session(context, () => registry.names('read'))` 取得清单，每次调用前执行一次 `tools()`，再交给 `execute()`。

测试见 [registry.test.ts](../src/registry.test.ts)、[permission.test.ts](../src/permission.test.ts) 和 [workflowEngine.test.ts](../src/workflowEngine.test.ts)。
