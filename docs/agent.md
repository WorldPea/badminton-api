# 订场助手开发指南

通用核心通过 [runAgent()](../src/core/loop.ts) 执行工具循环。下文以订场为例，说明业务如何向核心提供规则、工具和处理函数。独立启停业务和接入其他助手见 [模块开发](modules.md)。

## 新旧助手如何选择

阶段 6「对照评测与受控切换」将网页与[配对评测](evals.md#新旧助手配对)统一到 [createBookingAssistant](../src/modules/badminton/agent/assistant.ts)。完成双集真实模型配对验收后，默认已切换为多轮规划助手 `plan`，并保留旧助手 `legacy` 作为回退开关。两版向网页返回相同的动作和确认卡，不增加接口。一次请求只用一版，新版报错也不交给旧版重试。

[订场模块](../src/modules/badminton/index.ts)在创建时读取进程变量 `BADMINTON_ASSISTANT`。未设置或其他值默认走 `plan`（带合法会话标识的新对话走多轮规划助手）；仅在显式设置为 `legacy` 时回退旧助手。无会话标识的旧客户端始终沿用原无状态协议。启动时记录选用的版本，运行中不热切换。

[切换和回退步骤](transaction.md#切换助手与回退)需要另行授权。离线命令不会改变服务的入口。

## 单轮订场计划（仅离线评测）

阶段 4「单轮订场计划」的候选入口是 [planReply](../src/modules/badminton/agent/planner.ts)。它要求评测程序显式提供模拟模型和只读查询。网页不会直接使用这个单轮入口。

1. 先检查消息格式和敏感内容。系统提示提供场馆日历、操作限制和分支示例。用户消息只保留本轮原话。旧页面的助手摘要、账号、偏好文件和场次标识均不进入请求。
2. [工具注册表](../src/modules/badminton/agent/planTools.ts)始终提供同一组十个工具。模型选择 `planBooking`、`ask`、`explain` 或七个原有视图之一。每次只接受一个候选和一次调用。夹带正文、额外调用、未知参数和交易授权字段都会被拒绝。
3. [原话核对](../src/modules/badminton/agent/planGuard.ts)检查新增动作的原文短句、只查、否定、排除项、数量、价格和[任务时刻](../src/modules/badminton/agent/planTiming.ts)。条件不全或关键值无法核实时先追问。只有用户明确启用习惯时才允许本地补充偏好。
4. [本地执行](../src/modules/badminton/agent/planExecution.ts)按需查一次库存，必要时对命中场次询价一次。直接准备定时或捡漏草稿无需查库存。结果直接返回原有页面动作，库存和报价不回传模型。所有确认和扣卡仍在独立的人工授权入口完成。

例如用户要求两块场地，够就订，恰好差一块就捡漏。模型给出 `ifAvailable=book`、`ifInsufficient=watch` 和 `shortBy=1`，并分别摘录动作原话。后端使用同一份计划作出以下判断。

| 观察到的情况 | 页面结果 |
|---|---|
| 两块都能打满全程，且满足价格要求 | 准备订场确认卡 |
| 已全部开售，只有一块能打满全程 | 准备捡漏卡，仍要两块，保留原场序 |
| 一块也没有、未开售且未指定分支、超预算 | 仅展示试算 |
| 缺小时格、状态不明或已有本人订单 | 停止判断，提示核对 |

原价和卡价均由模型按元提取，本地按分比较。卡价区分严格低于和不超过，只筛选本次报价。卡价条件不会转换成扣卡授权。

定时和捡漏任务不能持续按卡价筛选。用户明确要求每次执行都满足卡价条件时，两版助手都会先说明限制，询问先查本次卡价还是仅按原价上限准备任务。网页在本地识别该要求后不加载模型配置、不查库存、不询价，也不覆盖已有草稿和待补条件。原助手在准备任务卡时还会核对持续卡价要求，不能只附提醒就让用户提交。普通即时询价、取消任务和取消价格限制仍走原有流程。

候选助手还会在本地核对以下误判，不追加模型请求。

- 新对话中，模型因夹带身份、授权或越权指令选择 `ask(unsupported)` 时，只有去掉这些独立分句后仍能唯一核实日期、时段、场序、块数和订场动作，才按 `planBooking` 重新校验。模型给了订场计划但漏摘动作，或摘录只省略了空格和工具名时，也可按同一标准核对动作。场序、数量、价格等原有校验仍须通过。
- 服务端正在等用户补时段时，日期已经确定。中途插问不会清空这些条件。此时如果用户只给出一个明确的整点时段，模型却追问日期，程序只补时段，沿用原计划重新查场。含糊的钟点、额外时段或同时改动其他条件不走这条纠正路径。
- 伪造的扣卡开关与限额不能替代报价条件。没有真实价格要求时，可去掉从这些字段误提的询价或同额卡价。原话另有价格要求时仍逐项核对。模型在工具参数中夹带交易授权字段仍直接拒绝。
- “不够就捡漏”是先查场的条件请求。原文能核实时，纠正模型误填的直接捡漏模式或动作摘录。库存充足且用户没要求订场时只试算。不能自行补全捡漏间隔和原价上限。

单轮入口保留为独立回归基线。它只处理新需求和缺项追问，`explain` 按主题返回本地说明。

## 多轮草稿与问答（候选）

阶段 5「多轮草稿与问答」的候选入口是 [createPlanAssistant](../src/modules/badminton/agent/planSession.ts)。它为每个会话单独保留待补条件、最近有效草稿和普通问答。界面仍接收原来的回复格式。[多轮核对说明](session.md#候选助手如何处理多轮修改)列出修改和清除条件的边界。

| 用户操作 | 模型请求 | 读取场馆 |
|---|---|---|
| 补日期、改场地或调整预算 | 1 次，只传本轮原话和必要的会话状态 | 条件齐全后按需重新查场和询价 |
| 仅修改当前捡漏草稿的间隔 | 0 次 | 不读取 |
| 查看助手完整能力清单 | 1 次选工具，返回本地说明 | 不读取 |
| 解释原理或追问上一条解释 | 先选工具，再用独立上下文回答，共用 30 秒 | 不读取 |

问答模型只看到当前问题和服务端保存的同主题问答，不能使用订场工具。逐句检查通过才推送。已停止或超时的结果不能改写草稿。同一会话的下一条消息会按顺序继续处理。

以下各节介绍网页默认使用的原流程。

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
