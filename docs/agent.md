# 订场助手开发指南

通用核心通过 [runAgent()](../src/core/loop.ts) 执行工具循环。下文以订场为例，说明业务如何向核心提供规则、工具和处理函数。独立启停业务和接入其他助手见 [模块开发](modules.md)。

## 普通问答与业务请求如何分流

| 用户消息 | 模型首轮 | 页面处理 |
|---|---|---|
| 你能做什么 | 允许自然语言或调用 `getCapabilities` | 显示功能介绍，不读取场馆信息 |
| 为什么要提前预检 | 允许自然语言 | 显示解释，不要求先给出打球日期 |
| 你好，帮我订场 | 必须选择业务工具 | 缺少条件时追问，条件齐全再试算 |
| 查看我的订单 | 必须选择业务工具 | 页面按动作读取订单，模型不能编写订单状态 |

通用核心默认要求调用工具。业务会话显式传入 `onText` 时，只有首轮用 `tool_choice: "auto"`。收到合法的工具调用就忽略附带正文。多工具、未知工具、参数不合规或响应截断时不能退回使用模型正文。工具反馈进入下一轮后恢复 `required`。笔记与 MCP 模块仍然要求工具调用。

再传入 `onPartial` 时，首轮改用 `stream: true`，核心把到目前为止的全文交给它，由业务层决定放出哪些。流式响应拼成与普通响应相同的结构后，走同一套校验。服务忽略 `stream`、直接返回 JSON 也能用。中途断流、格式错误或超长按模型不可用处理，不重试，也不使用半截文字。没有 `onPartial` 时，请求体与原来逐字节相同。

普通文本走独立的 `{ action: "text", text }` 分支。页面用 `textContent` 展示，既不解析里面的命令，也不把普通问答加入订场历史。询问功能后可以继续修改原方案，建单、极速、扣卡选项和扣卡限额需要重新确认。具体规则见[普通对话与安全边界](hybrid.md)。

## 从一个需求看两轮调用

假设用户说「周六 14–16 点，按 B7、B6、B4 要两块，总价最多 500 元，够就订，不够就捡漏」。下面用已开售、仅 B7 全程可用的模拟库存说明一次请求。

```mermaid
sequenceDiagram
    participant Page as 客户页面
    participant Server as server.ts
    participant Adapter as 订场适配
    participant Loop as 通用工具循环
    participant LLM as 模型
    participant Reads as 本地只读函数
    Page->>Server: POST /api/agent
    Server->>Adapter: 消息、必要配置、reads
    Adapter->>Loop: 本次请求的规则和工具
    Loop->>LLM: 首轮工具定义与对话
    LLM-->>Loop: queryAvailableCourts(选场条件)
    Loop->>Adapter: 通过本轮白名单校验的工具调用
    Adapter->>Reads: matrix(date)
    Reads-->>Adapter: 场次矩阵
    Adapter-->>Loop: feedback 仅含库存摘要
    Loop->>LLM: 工具调用、结果摘要和收窄后的工具清单
    LLM-->>Loop: prepareWatchTask({})
    Loop->>Adapter: 执行已校验的工具
    Adapter-->>Loop: reply 包含 watch 草稿和库存信息
    Loop-->>Server: 结束请求，返回草稿
    Server-->>Page: 展示待确认卡，未挂任务
```

第一轮工具调用带有唯一的调用 ID。第二轮输入中，助手的工具调用后紧跟同一 ID 的工具结果。上例的结果正文为：

```json
{"status":"insufficient","availableCount":1,"requestedCount":2}
```

如果第二轮选择捡漏，`makeDraft()` 沿用原来的两块要求、场地顺序和上限。单独要求挂捡漏或定时任务时，可以首轮直接生成草稿。下条消息如果只改间隔，服务端可以从短期会话中取出草稿直接修改，无需调用模型。需要模型时才开始新的工具循环。

## 代码地图

| 模块 | 主要职责 |
|---|---|
| [index.ts](../src/modules/badminton/agent/index.ts) | 对外提供 `agentReply`、配置读取和草稿校验。原来的 [src/agent.ts](../src/agent.ts) 保留兼容导出。 |
| [core/loop.ts](../src/core/loop.ts) | 校验对话历史、组织最多三轮调用、检查重复 ID，区分本地回复与回传给模型的结果。 |
| [core/registry.ts](../src/core/registry.ts) | [工具注册中心](modules.md#工具注册中心)。校验参数、分发调用，只执行本轮开放的工具。 |
| [core/permission.ts](../src/core/permission.ts) | 定义工具级别和[人工授权](transaction.md#授权怎样表达)，阻止模型触发写操作。 |
| [core/workflow.ts](../src/core/workflow.ts) | 不含业务词汇的[步骤引擎](workflow.md#步骤怎样定义)，给出当前步骤和本步允许的工具。 |
| [core/client.ts](../src/core/client.ts) | 读取模型配置，发送工具定义，接收并校验单个 `tool_call` 的名称、参数格式和字段名。 |
| [core/models.ts](../src/core/models.ts) | 用注册表检查模块名并选择[服务端模型](models.md)。 |
| [core/trace.ts](../src/core/trace.ts) | 可选的[执行追踪](tracing.md)，仅记录工具名、轮次、耗时、结果分类和用量等元数据。 |
| [agent/semantics.ts](../src/modules/badminton/agent/semantics.ts) | 核对首份方案，列出有分歧的条件，并识别后续修改点名的字段。 |
| [agent/session.ts](../src/modules/badminton/agent/session.ts) | 使用 [SessionStore](../src/core/session.ts) 中的草稿[核对跨轮修改](session.md)，沿用未点名的条件。 |
| [agent/preferences.ts](../src/modules/badminton/agent/preferences.ts) | 仅明确要求时补充[常用条件](preferences.md)，处理排除与冲突。 |
| [agent/conversation.ts](../src/modules/badminton/agent/conversation.ts) | 识别普通问答和追问，隔离订场历史，定义能力工具 `getCapabilities`、普通问答提示词和本地说明。 |
| [agent/textGuard.ts](../src/modules/badminton/agent/textGuard.ts) | 检查模型普通回答中的虚假交易结论、实时状态断言和索要敏感信息等内容，并逐句放出通过检查的文字。 |
| [agent/workflow.ts](../src/modules/badminton/agent/workflow.ts) | 从用户消息识别[只读要求、条件分支和卡价门槛](workflow.md)。 |
| [agent/loop.ts](../src/modules/badminton/agent/loop.ts) | 维护本次请求内的 `fixed` 和 `snapshot`，向工具提供 `propose()` 和 `clarify()`，生成库存摘要、确认卡或追问。 |
| [agent/prompt.ts](../src/modules/badminton/agent/prompt.ts) | 补充场馆凭据检查，生成场馆当地日历与规则，维护追问文本。 |
| [tools.ts](../src/modules/badminton/agent/tools.ts) | 在 `definitions` 声明每个工具的说明、参数、级别和处理函数，组成 `bookingTools`。`availableTools()` 只列出定义，供测试核对。 |
| [policy.ts](../src/modules/badminton/agent/policy.ts) | 用 `bookingWorkflow` 定义每一步开放哪些工具。`canUseTool()` 供会话核对草稿动作。 |
| [draft.ts](../src/modules/badminton/agent/draft.ts) | 检查日期、场地、数量、时段和上限，补全开抢或截止时间。 |
| [inventory.ts](../src/modules/badminton/agent/inventory.ts) | 校验目标窗口是否完整，直接调用 [select.ts](../src/select.ts) 选择场地，保留本轮询价需要的格子。 |
| [types.ts](../src/modules/badminton/agent/types.ts) | 约定只读依赖、工具调用、消息、草稿、库存和页面返回类型。 |

## 哪些工具会继续调用模型

- 查询工具 `queryAvailableCourts`、`queryCardPrice` 将库存和价格摘要交回模型。后续轮次复用快照，询价使用选中场次的原始格子。
- `ask` 返回预设问题。`previewBooking` 展示试算。`prepareBooking` 试算通过时返回订场草稿，未通过时可以继续根据结果选择工具。`prepareReleaseTask` 和 `prepareWatchTask` 返回任务草稿。
- `getStadiumInfo`、`getBookingRules`、`checkLoginStatus`、`listTasks`、`listOrders`、`prepareCancelTask`、`prepareRefund` 返回视图动作和可选日期。[页面](../public/agent.js) 在本地查询或定位，任务、订单和退款明细不会作为工具结果发给模型。

## 库存如何限制下一轮

订场业务首轮最多提供 14 个工具。明确只查询时移除三个生成订场或任务草稿的工具。刚提出「够就订，不够就捡漏」时，只提供追问、查库存、询价和内部先查库存的 `prepareBooking`。只说了「不够就捡漏」时，连订场方案也不开放。

已有库存快照时，`ask` 和 `previewBooking` 始终保留。下表列出库存允许的其他工具，实际还要满足[用户要求](workflow.md)。条件请求只开放用户提过的分支。

| 查询结果 | 额外开放的工具 |
|---|---|
| 数量充足，未询卡价 | `queryCardPrice`，没有卡价要求时还可选 `prepareBooking` |
| 数量充足，报价满足要求 | `prepareBooking` |
| 无合格报价、卡价超限，或超出用户或系统原价上限 | 无 |
| 已全部开售但数量不足 | `prepareWatchTask` |
| 数量不足且尚未全部开售 | `prepareReleaseTask` |

缺少必要的场地或小时格、库存异常、存在本人订单等情况会中止查询。模型请求共用 30 秒超时信号，场馆调用由自己的客户端控制超时。查到完整库存后，如果后续模型不可用、超时或轮次用尽，助手只展示试算并注明原因。协议错误、查询失败和越权仍然报错。

用户停止或断开连接时，`runAgent()` 收到的 `signal` 会取消模型请求，不再执行工具，并抛出中断原因。这种情况不展示试算，也不算模型故障。

## 维护时容易混淆的边界

1. **提示词与硬校验**。工作流在调用前限制工具，查场后移除选场字段并拒绝额外参数。带会话标识的后续请求还会核对旧草稿。第一份草稿会按用户原话逐项核对，识别出的条件和草稿不一致时先追问，见[会话](session.md)。程序不能识别所有自然语言表达，没认出的说法仍以模型的理解为准，需要用户核对。
2. **价格与身份**。浏览器草稿上限以元计，库存原价和卡价以分计。模型只接收本次判断所需的汇总值。具体单位见 [选场说明](booking.md)。用户消息中的常见敏感格式会被拦截，仍应避免输入个人信息。
3. **展示与交易**。页面只根据校验后的动作渲染。模型工具只有 `read` 和 `confirm` 两级，`confirm` 只生成待确认草稿。建单、挂任务、扣卡、取消和退款都没有对应的模型工具，提交路径见 [交易保护](transaction.md)。
4. **参数不合规与多余参数**。订场条件缺失或填错时，`clarify()` 返回对应的追问，不读库存。模型传入未声明的字段（例如 `confirm`、`cardPay`）时直接拒绝，不当成填写错误处理。

## 新增工具

1. 在 [types.ts](../src/modules/badminton/agent/types.ts) 的 `ToolName` 加名称，在 `definitions` 写明级别、说明、参数和处理函数。声明顺序就是发给模型的顺序。
2. 在 `bookingWorkflow` 中决定哪几步开放它，再检查页面能否处理返回的动作。
3. 更新 [registry.snapshot.json](../src/registry.snapshot.json)。[注册中心测试](../src/registry.test.ts)按字节核对发给模型的 JSON，不一致就说明模型看到的定义变了。
4. 用 [Agent 测试](../src/agent.test.ts) 验证参数边界和结果脱敏。涉及工作流时，在[离线评测](evals.md)里同时覆盖正常调用和模型误选工具的情况。
