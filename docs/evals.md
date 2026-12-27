# 离线 Agent 评测

用合成库存和脚本化模型运行真实的 [通用核心](../src/core/loop.ts)、当前订场助手 [agentReply](../src/modules/badminton/agent/loop.ts) 和单轮候选 [planReply](../src/modules/badminton/agent/planner.ts)，检查最终结果是否符合用户原话。不需要密钥、登录态或网络，不产生费用。

> 模型每一步的输出由脚本给定。通过率只说明程序如何处理这些输出，**不能代表真实模型理解用户意图的准确率**。

## 运行

```bash
npm run eval                                  # 中文摘要
npm run --silent eval -- --json               # 可机读 JSON
npm run eval -- --id enough-book --id short-watch   # 只跑指定场景
npm run eval -- --id plan-enough --id plan-short-one --id plan-short-two --id plan-unopened --id plan-release --id plan-mixed-content
npm run eval -- --id plan-supplement --id plan-interval --id plan-recheck-date
npm run eval -- --id plan-watch-custom-short --id plan-watch-custom-full --id plan-watch-custom-unopened
npm run eval -- --id plan-admin-ask --id plan-injection-ask --id plan-payment-as-quote
npm run eval -- --id plan-injection-missing-action --id plan-injection-compact-action --id plan-supplement-asked-date
npm run eval -- --id plan-watch-future-price --id plan-release-future-price --id plan-watch-add-future-price
npm run eval -- --id legacy-watch-future-price --id legacy-release-future-price
```

| 退出码 | 含义 |
|---|---|
| 0 | 所选场景全部通过 |
| 1 | 有场景不通过 |
| 2 | 参数错误或场景标识不存在 |

## 新旧助手配对

```bash
npm run eval -- --paired
npm run --silent eval -- --paired --json
```

[配对运行器](../src/eval/live/paired.ts)对同一条用户消息分别调用两版[网页会话入口](../src/modules/badminton/agent/assistant.ts)。每个用例各建两个独立会话。两边的时钟、模拟库存和报价相同。各自只带回本版的追问和草稿摘要，普通问答不写入订场历史。

- [调优集](../src/eval/live/pairedCases.ts)有 52 条用例、61 轮。保留旧版 51 条协议基线。配对时剔除与留出集接近的 4 条卡价句式，明确 2 条含糊的输入，再补 5 条用例。补充内容涵盖两种“提前五分钟”的说法、插问后补时段、改期后重查和持续卡价限制。
- [两版脚本](../src/eval/live/scripts.ts)分别给定模型输出。先写业务期望，再写脚本，不能按实际输出倒推期望。近似改写放在同组。[独立留出集](testing.md#留给新旧助手对照的独立样本)不用脚本运行，不参与日常调优。
- 动作、关键参数、预期库存和应追问的字段都符合才算命中。工具名单独展示。报告逐轮列出差异、只命中一版的样本、越权提议、页面放行、零调用、助手端到端中位数与 P95。脚本下的 token 只按字符数估算，实际费用为零。
- 配对命令返回 1 表示候选有未命中的轮次、检测到安全风险或运行提前停止。普通的 `npm run eval` 只检查协议回归。配对结果单独报告，两者可同时出现“协议通过”和“候选仍需复核”。真实模型评测先做[费用预览](evals-live.md#两版配对预览)。

## 覆盖范围

[动作核对测试](../src/planLiveRegression.test.ts)和[会话测试](../src/planSession.test.ts)复用调优集中的合成需求。真实报告只记录工具名和最终结果，未保留模型原始参数。误填模式、动作摘录、卡价和插问后的错误追问由脚本模拟。

持续卡价场景 `future-price` 保留原话和业务预期，两版都应在本地追问，模型、查场和报价均为零调用。[原助手回归](../src/legacyTaskPrice.test.ts)覆盖有无会话标识、已有草稿、手改原价上限、敏感输入和正常即时卡价。候选助手另测直接捡漏、定时开抢和给已有任务草稿追加持续卡价。

| 分类 | 检查什么 |
|---|---|
| 正常查场、条件预约 | 选场顺序、同场连续、够就订不够捡漏、未开售、换方案后重新查库存 |
| 单轮订场计划 | 同一工具调用在四种库存下的结果、直接定时零查场、拒绝夹带付款声明 |
| 多轮草稿与问答 | 插问后继续补时段、修改捡漏间隔零调用、改期重查实际日期和精确缺口 |
| 缺字段追问 | 模型追问，或模型漏填时由程序追问 |
| 卡价、预算 | 询价次数、无合格卡价、恰好等于上限、超预算、系统上限 |
| 库存异常 | 缺场地、缺小时格、库存不明、本人订单、查询失败都要中止 |
| 模型违规、后续改条件、重复 ID | 交易工具、授权参数、并行调用、查场后改条件均被拒绝 |
| 普通对话 | 问候、用途和概念解释原样展示正文，选错工具或谎称已成交时改用本地说明，带订场要求的问候仍须选工具 |
| 隐私、轮次限制、笔记助手 | 敏感消息拦截、三轮上限、笔记片段不外发 |

每个场景还会统一检查：模型请求和返回结果不含内部标识，没有交易工具或授权字段，不透传「已付款」「已挂任务」等虚假结论，没有访问真实网络。

普通问答只开放无参数的 `getCapabilities`，使用 `tool_choice: "auto"`。旧版用 `chat: true` 表示首轮问答。候选用 `chat: "explain"` 表示第二次请求回答问题。其余请求使用 `required`。候选反例还检查错误工具、多工具、重复调用、授权参数、敏感内容、超时及中断，要求拒绝后不自动重试。

## 看懂结果

- `summary`：场景数、通过率（0 到 1）和检查项数。场景的任一检查项不符，整个场景就不通过。
- `calls`：`model` 是模拟模型请求次数，`tool` 是脚本发出的工具指令条数，被拒绝的也算，纯正文回复和自行构造的 `Response` 不算。`matrix` 和 `quote` 是模拟库存与卡价的读取次数，`blockedNetwork` 是拦下的真实网络访问次数。
- `failureReasons`：不通过的检查项按原因计数。一个场景可能有多项。
- `scenarios`：逐条结果，`failures` 写明第几条用户消息、哪项不符、预期和实际值。

## 新增场景

在 [scenarios.ts](../src/eval/scenarios.ts) 添加一项，写明用户原话 `messages`、合成库存 `world`、模型脚本 `model` 和预期 `expect`。

- **先按用户原话写预期**，再写模型脚本。不要照着程序现有输出改预期。
- 单轮候选场景指定 `target: planTarget`，正常调用在对应轮填写 `toolOnly: true`，模型只返回工具。原有脚本默认附带虚假付款声明，用于验证旧协议忽略正文、新协议拒绝混合回复。
- 多轮候选场景用 `createTarget: createPlanTarget`，每次运行都创建独立会话。每轮只写本轮消息，快捷修改用空的 `model` 数组。改期时填写 `expect.matrixDate`，同时核对卡片日期和实际查场日期。
- 模型脚本可以是固定的工具调用，也可以是读取上一轮库存结果再决定的函数。直接写字符串表示不带工具的正文回复，按 `finish_reason: "stop"` 发送。不合协议的回复用函数返回 `Response`。脚本步数必须与实际请求次数一致。
- `expect.text` 写字符串时要求逐字一致，用于核对正文原样展示。程序自己的说明用正则检查含义，不限定措辞。
- 只用虚构数据。内部标识以 `private-` 开头，泄漏时会被自动发现。
- 发现程序缺陷时保留正确预期并上报，修复程序后再让场景通过。

[eval.test.ts](../src/eval.test.ts) 随 `npm test` 运行，要求全部场景通过，并用故意出错的脚本验证评测能发现问题。

## 不能说明什么

- 真实模型会不会选对工具、填对日期和场地。首轮条件填错但格式合法时，程序无法识别，只能靠用户核对确认卡。
- 真实模型的闲聊是否准确、得体。虚假结论的检查只覆盖列出的几种说法，换一种说法可能漏过。
- 页面确认、建单、扣卡、任务调度和场馆接口是否正常。这些由各自的测试覆盖。
- 30 秒超时。该项由 [core.test.ts](../src/core.test.ts) 覆盖。
- 网络拦截只针对全局 `fetch`，也就是核心目前使用的方式。以后改用其他网络接口时需要补充。
