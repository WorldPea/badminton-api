# 订场助手的确定性工作流

本页讨论订场业务请求。[普通问答](agent.md#普通问答与业务请求如何分流)单独处理。用户既打招呼又要求订场时，仍然走下面的流程。

模型负责把用户的话转成选场条件。用户明确说出的分支、只读要求和卡价条件由程序识别并执行，模型选错工具也不能跳过。识别结果只会收紧可用工具，不会授权建单、挂任务或扣卡。

## 处理顺序

```mermaid
stateDiagram-v2
    state "request（起点：默认 14 工具，allow 按模式收窄）" as request
    state "inspect（条件请求待查库存：禁止直接挂任务）" as inspect
    state "available（数量够未超限：合格卡价才开放 prepareBooking）" as available
    state "insufficient（已开售但不足：可开放 prepareWatchTask）" as insufficient
    state "notOnSale（未全开售：可开放 prepareReleaseTask）" as notOnSale
    state "overBudget（超原价上限：仅 ask / previewBooking）" as overBudget

    [*] --> request: readWorkflow() 解析模式与分支
    request --> inspect: conditional 且尚无库存
    request --> available: 查库存命中且未超原价上限
    request --> insufficient: 全部开售但数量不足
    request --> notOnSale: 尚未全部开售
    request --> overBudget: 超过原价上限

    inspect --> available: queryAvailableCourts 命中
    inspect --> insufficient: 全部开售但不足
    inspect --> notOnSale: 尚未全开售
    inspect --> overBudget: 超原价上限
    available --> available: 未询卡价时先调 queryCardPrice
```

1. [readWorkflow()](../src/modules/badminton/agent/workflow.ts) 按时间顺序读取用户消息，得出本次请求的模式和卡价条件。
2. [bookingWorkflow](../src/modules/badminton/agent/policy.ts) 按模式和库存得出当前步骤和本步开放的工具。选了未提供的工具会报错。
3. [agentReply()](../src/modules/badminton/agent/loop.ts) 查库存，按需询价，返回追问、只读结果或待确认方案。

| 模式 | 用户怎么说 | 首轮 | 查到库存后 |
|---|---|---|---|
| `conditional` | 够就订，不够就捡漏 | 追问、查库存或询价。明确要求够就订时也可选先查库存的 `prepareBooking` | 见下表 |
| `query` | 仅查询、不预约、先别订、先别挂、不要捡漏 | 不提供三种 `prepare*` | 只能展示或询价 |
| `unclear` | 仅查询，但是帮我订两块 | 模型选订场类工具时追问 | 不查库存 |
| `open` | 其他说法，包括直接挂任务 | 14 个工具 | 沿用原规则 |

条件请求的分支：

| 库存结果 | 可以生成的方案 |
|---|---|
| 数量够、未超限额、满足卡价条件 | 用户说过「够就订」才有订场方案 |
| 全部开售但数量不足 | 用户说过「不够就捡漏」才有捡漏方案 |
| 尚未全部开售 | 用户说过「没开售就定时抢」才有定时方案 |
| 超过原价上限，或没有合格卡价 | 只展示结果 |

缺场地、缺小时格、库存不明或存在本人订单时中止查询，不算售罄。

## 步骤怎样定义

[core/workflow.ts](../src/core/workflow.ts) 只负责推进步骤和给出工具，不认识订场词汇。订场的步骤写在 [policy.ts](../src/modules/badminton/agent/policy.ts)：

| 步骤 | 什么时候到达 | 特点 |
|---|---|---|
| `request` | 起点 | 开放 14 个工具，再按用户要求收窄 |
| `inspect` | 条件请求，还没有库存 | 不能直接挂任务。刚提出时也不能只试算或改看其他视图 |
| `available` | 数量够且未超限额 | 卡价满足条件才能准备订场，没询过价才能询价 |
| `insufficient` | 全部开售但数量不足 | 可以准备捡漏 |
| `notOnSale` | 尚未全部开售 | 可以准备定时抢场 |
| `overBudget` | 超过原价上限 | 只能追问或展示 |

`next` 按状态选择下一步，`allow` 是各步共用的限制，用来排除用户没要求的分支。引擎不保存位置，每轮都从起点按最新库存重新推进，所以查到库存后不需要另外切换步骤。

笔记助手只有搜索一步，用的是同一个引擎。接口见[通用基座接口](modules.md#通用基座接口)。

## 识别范围

- 中文说法由 [agent/workflow.ts](../src/modules/badminton/agent/workflow.ts) 识别，只认 [workflow.test.ts](../src/workflow.test.ts) 中列出的这类明确说法。「不要订 A1」是排除场地，「捡漏规则是什么」是提问，都不改变模式。没识别到时按 `open` 处理。
- 补充日期、场地时沿用上文的要求。新的明确要求会替换旧要求，例如先说「只查询」，再说「帮我订」。
- 「先别挂」会一直生效，直到用户重新要求挂任务或订场，只回「挂上吧」也算。「不要挂周日的」「不要挂太久」是在改条件，不算暂停。
- 沿用上文条件时仍可查看任务、订单等本地视图。

## 限额与卡价

- 原价限额取用户上限与系统上限中较小的一个。用户没说上限时也按系统上限试算。
- 「卡价不超过 440 就订」由程序询价核对，按整单比较。它不写入 `maxPrice`，也不代表同意扣卡。
- 按每块说的上限、中文数字或折扣无法可靠换算，生成订场方案前会先追问。
- 任务草稿不保存卡价条件，`timing` 会提醒用户在授权扣卡时另填上限。

## 故障处理

已查到完整库存后，如果模型不可用、超时或轮次用尽，返回 `preview`，在 `timing` 说明只展示已查到的结果。候选场地和块数不变。

以下情况仍然报错：还没有可信库存、询价失败、模型返回格式有误、选择未提供的工具或修改查询条件。

## 局限

- 模型首轮填错日期、场地或块数时，程序会追问有分歧的项目。没认出的说法仍以模型的理解为准，需用户核对确认卡。
- 没识别到的说法仍靠模型理解。增加说法时，同时补充正例和反例。
- 每次请求独立识别。这里不检查用户提交时的方案是否仍与对话一致。
