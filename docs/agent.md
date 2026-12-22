# 订场助手开发指南

通用核心通过 [runAgent()](../src/core/loop.ts) 执行工具循环。下文以订场为例，说明业务如何向核心提供规则、工具和处理函数。独立启停业务和接入其他助手见 [模块开发](modules.md)。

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

如果第二轮选择捡漏，`makeDraft()` 沿用原来的两块要求、场地顺序和上限。单独要求挂捡漏或定时任务时，可以首轮直接生成草稿。用户发下一条消息会开始新的循环。

## 代码地图

| 模块 | 主要职责 |
|---|---|
| [index.ts](../src/agent/index.ts) | 对外提供 `agentReply`、配置读取和草稿校验。原来的 [src/agent.ts](../src/agent.ts) 保留兼容导出。 |
| [core/loop.ts](../src/core/loop.ts) | 校验对话历史、组织最多三轮调用、检查重复 ID，区分本地回复与回传给模型的结果。 |
| [core/client.ts](../src/core/client.ts) | 读取模型配置，发送工具定义，接收并校验单个 `tool_call` 的名称、参数格式和字段名。 |
| [agent/loop.ts](../src/agent/loop.ts) | 维护本次请求内的 `fixed` 和 `snapshot`，按订场条件决定工具集合，生成库存摘要或确认卡。 |
| [agent/prompt.ts](../src/agent/prompt.ts) | 补充场馆凭据检查，生成场馆当地日历与规则，维护追问文本。 |
| [tools.ts](../src/agent/tools.ts) | 在 `definitions` 注册参数、工具类别和页面动作。`availableTools()` 只向模型输出协议要求的字段。 |
| [policy.ts](../src/agent/policy.ts) | 用 `canUseTool()` 判断本轮允许的工具。 |
| [draft.ts](../src/agent/draft.ts) | 检查日期、场地、数量、时段和上限，补全开抢或截止时间。 |
| [inventory.ts](../src/agent/inventory.ts) | 校验目标窗口是否完整，直接调用 [select.ts](../src/select.ts) 选择场地，保留本轮询价需要的格子。 |
| [types.ts](../src/agent/types.ts) | 约定只读依赖、工具调用、消息、草稿、库存和页面返回类型。 |

## 哪些工具会继续调用模型

- 查询工具 `queryAvailableCourts`、`queryCardPrice` 将库存和价格摘要交回模型。后续轮次复用快照，询价使用选中场次的原始格子。
- `ask` 返回预设问题。`previewBooking` 展示试算。`prepareBooking` 试算通过时返回订场草稿，未通过时可以继续根据结果选择工具。`prepareReleaseTask` 和 `prepareWatchTask` 返回任务草稿。
- `getStadiumInfo`、`getBookingRules`、`checkLoginStatus`、`listTasks`、`listOrders`、`prepareCancelTask`、`prepareRefund` 返回视图动作和可选日期。[页面](../public/agent.js) 在本地查询或定位，任务、订单和退款明细不会作为工具结果发给模型。

## 库存如何限制下一轮

首轮提供全部 14 个工具。已有库存快照时，`ask` 和 `previewBooking` 始终保留，其余工具按下表开放。

| 查询结果 | 额外开放的工具 |
|---|---|
| 数量充足，未询卡价 | `prepareBooking`、`queryCardPrice` |
| 数量充足，已取得合格卡价 | `prepareBooking` |
| 未获得合格卡价，或超出原价预算 | 无 |
| 已全部开售但数量不足 | `prepareWatchTask` |
| 数量不足且尚未全部开售 | `prepareReleaseTask` |

缺少必要的场地或小时格、库存异常、存在本人订单等情况会中止查询。模型请求共用 30 秒超时信号，场馆调用由自己的客户端控制超时。协议错误、查询失败和模型超时都不会触发交易。

## 维护时容易混淆的边界

1. **提示词与硬校验**。先查再订、只修改用户点名的条件等要求由提示词指导。代码在查场后移除选场字段，并拒绝额外字段。这个限制仅在同一次请求内生效，不能保证模型在首轮或下一条消息中理解正确。
2. **价格与身份**。浏览器草稿上限以元计，库存原价和卡价以分计。模型只接收本次判断所需的汇总值。具体单位见 [选场说明](booking.md)。用户消息中的常见敏感格式会被拦截，仍应避免输入个人信息。
3. **展示与交易**。页面只根据校验后的动作渲染。建单、挂任务、扣卡、取消和退款都没有对应的模型写入工具。提交路径见 [交易保护](transaction.md)。

新增工具时，先更新 `ToolName` 和 `definitions`，再检查 `canUseTool()`、对应的分派分支以及页面处理。用 [Agent 测试](../src/agent.test.ts) 验证可用工具、参数边界和结果脱敏。
