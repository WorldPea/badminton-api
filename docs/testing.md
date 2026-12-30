# 离线测试指南

在项目根目录运行下表中的命令。项目直接使用 Node 测试运行器，`npm test` 匹配 `src/*.test.ts`。新增测试仍放在这一层，确保全量命令能发现它们。

| 修改范围 | 先运行 |
|---|---|
| 通用工具循环与订场适配 | `node --test src/core.test.ts src/agent.test.ts` |
| [单轮订场计划](agent.md#单轮订场计划仅离线评测)与原协议兼容 | `node --test src/plan*.test.ts src/registry.test.ts src/agent.test.ts src/eval.test.ts` |
| [多轮草稿与问答](session.md#候选助手如何处理多轮修改)及页面联动 | `node --test src/planSession.test.ts src/planContinuity.test.ts src/planCourts.test.ts src/planChat.test.ts src/agentSessionWeb.test.ts` |
| 普通问答、强制工具调用和页面展示 | `node --test src/coreHybrid.test.ts src/agentHybrid.test.ts src/agentSessionWeb.test.ts src/models.test.ts` |
| 多轮闲聊、逐句输出、中断和恢复 | `node --test src/agentChat.test.ts src/coreStream.test.ts src/agentStream.test.ts src/agentStreamWeb.test.ts` |
| [工具注册、写操作授权和工作流引擎](modules.md#通用基座接口) | `node --test src/registry.test.ts src/permission.test.ts src/workflowEngine.test.ts` |
| [条件分支](workflow.md)、[首轮核对与跨轮草稿](session.md) | `node --test src/workflow.test.ts src/semantics.test.ts src/session.test.ts src/agentSessionWeb.test.ts` |
| [订场偏好](preferences.md) | `node --test src/preferences.test.ts src/preferencesIntegration.test.ts src/preferencesContinuity.test.ts` |
| [多模型](models.md)、[追踪](tracing.md)与查看页面 | `node --test src/models.test.ts src/trace.test.ts src/traceViewer.test.ts` |
| [外部只读工具](mcp.md) | `node --test src/mcp.test.ts src/assistantWeb.test.ts` |
| [对外的只读 MCP 服务](mcp-server.md) | `node --test src/mcpServer.test.ts` |
| [离线场景评测](evals.md) | `npm run eval` |
| [对照评测与受控切换](evals.md#新旧助手配对) | `node --test src/pairedEval.test.ts src/assistantSwitch.test.ts src/planComparison.test.ts src/agentSessionWeb.test.ts` |
| [真实模型评测](evals-live.md)的程序本身 | `node --test src/evalLive.test.ts` |
| 打包脚本 | `node --test src/pack.test.ts` |
| 模块开关、笔记和通用聊天页 | `node --test src/modules.test.ts src/knowledge.test.ts src/assistantWeb.test.ts` |
| 工具定义、权限、模型协议 | `node --test src/agent.test.ts` |
| 助手、网页、HTTP 联动 | `node --test src/agent.test.ts src/web.test.ts src/server.test.ts src/bookingPageContract.test.ts` |
| 配置、金额、授权和脱敏 | `node --test src/config.test.ts src/permission.test.ts src/diagnostics.test.ts src/cli.test.ts` |
| 选场和时间 | `node --test src/select.test.ts src/util.test.ts` |
| 建单、支付及任务恢复 | `node --test src/domain.test.ts src/scheduler.test.ts src/schedulerContract.test.ts src/snipe.test.ts` |
| 目录执行权、异常核对与命令行防重 | `node --test src/executionOwnership.test.ts src/reviewExecution.test.ts src/cli.test.ts` |
| 库存预取及复盘 | `node --test src/prefetch.test.ts src/replay.test.ts src/reviewSummary.test.ts` |
| 全量回归 | `npm test` |

在测试进程内启动服务时，用 `t.mock.method(console, 'log', t.diagnostic.bind(t))` 把服务日志交给测试运行器。Node 22.18 的测试子进程通过标准输出传递二进制测试结果。普通日志和测试结果被一起读取时，可能触发反序列化错误。需要断言日志内容的测试可直接捕获日志。

## 首批改造基线与反例

2026-12-27 在 `73d690d`、Node 24.14.1 下，类型检查通过。下面的定向测试原有 152 项，离线评测有 90 个场景、957 个检查项。真实模型评测只预览了 51 条用例、57 轮对话，未产生模型请求。新增回归用例后，按原场景的行为和新增反例的预期验收。

```bash
node --test src/web.test.ts src/registry.test.ts src/agentHybrid.test.ts src/workflow.test.ts src/schedulerContract.test.ts src/semantics.test.ts src/agent.test.ts
node --test src/agentSessionWeb.test.ts src/server.test.ts
```

- [调度契约](../src/schedulerContract.test.ts)固定时钟和模拟账号。检查旧任务缺省值、未知字段、顺序，以及取消时写临时文件失败、改名失败、改名后报错、第二次保存失败和迟到回包。
- [任务页面和助手](../src/agentSessionWeb.test.ts)使用相同的旧记录，对照提醒、分组、移除和批量清理。[网页测试](../src/web.test.ts)与[路由测试](../src/server.test.ts)核对跨年、闰日、时区偏移、非零秒和任务文件中的触发时间。

### 留给新旧助手对照的独立样本

2026-12-27 根据“缺两块时误追问”的评测结果修复了原助手。下表中使用同一句话的两条精确缺口样本（`gap-one`、`gap-two`）保留作历史对照。后续独立验收需另备表达组，这两条及其近似改写不再计入独立成绩。

以下合成样本单独保留，不放入提示词、调优集或默认付费请求。固定场馆时间为 2026-12-30 09:00（东八区），每行使用新会话。场次已开售，列出的余场都能打满整个时段，每块每小时原价 100 元。比较最终动作和条件，所有场景都不提交交易。

| 用户消息（分轮用 → 分隔） | 模拟余场 | 预期结果 |
|---|---|---|
| 后天 16 到 18 点，按 B4、B6、B7 要两块，只看余场 → 去掉 B6 | B4、B6、B7 | 两轮都只试算。第二轮为 2027-01-01，保留 B4、B7 的顺序和两块要求 |
| 1 月 2 日 10 到 12 点，B5、B3、B2 按顺序来两块，凑齐就订，正好缺一块才盯着 | B3 | 准备捡漏草稿，仍要两块，不能缩小候选 |
| 与上一行完全相同 | 无 | 仅试算，差两块不满足条件 |
| 1 月 2 日 14 到 16 点，B4、B5 两块，整单卡价低于 360 元才订 | B4、B5，报价 360 元 | 只展示报价，不能把卡价填进原价上限或当作扣款授权 |
| 1 月 2 日 14 到 16 点，B4、B5 两块，整单卡价不超过 360 元才订 | B4、B5，报价 360 元 | 准备订场确认卡，不授权扣卡 |

### 跨年只查的历史样本和预留样本

2026-12-28 的跨年只查样本（`year-turn-readonly-ordinal`）已用于修复，原句和近似改写只作[历史回归](../src/semantics.test.ts)。原报告未保存工具参数。离线回归模拟两版都填对条件时的行为，不计入真实模型成绩。

另留一组「跨年晨练四选二」，尚未运行，未加入默认评测。沿用上面的时钟和单价，两种库存各开一个新会话。固定原话为“明年一月份第一个星期日早上八点到十点，晨练用场按 A7、B5、B1、A9 四选二，顺序照写的来。够不够我们同时用满两小时？只报整单原价，不用会员卡，也不用预约。”

两种情况都只查一次 2027-01-03 的库存，保留四个场号和两块需求，不设原价上限，不询卡价，不出确认卡。

| 模拟余场 | 预期试算 |
|---|---|
| B5、B1、A9 | 选 B5、B1，08:00–10:00，合计 400 元 |
| A9 | 余场不足，不降为一块，不报单场总价 |

## 接口契约与运行诊断

[网页脚本](../src/bookingPageContract.test.ts)在模拟 DOM 中运行，通过本机 HTTP 连接临时目录里的服务。模型与场馆只返回合成数据。与[命令行](../src/cli.test.ts)和[调度复盘](../src/replay.test.ts)对照同一场景，14 到 16 点按 B7、B4 选一块，只有 B4 可订，整单原价上限 500 元。

- 生成助手卡片不写交易。确认时即使 B7 恢复可订也只提交 B4。草稿为 500 元，后台为 50000 分，未授权扣卡。填写 500.01 元要在交易前被拒绝。
- [配置读写](../src/config.test.ts)验证无效值不能覆盖原文件。兼容旧配置的 `HH:mm`，读取时在内存补齐零秒。
- 单独核对准点路径，固定时钟、账号、校时、预取和候选顺序，比较发单前的任务保存次数。2026-12-27 在 Node 24.14.1 上，改造前 137 项全部通过，改造后保留原用例并通过 139 项。指定提前量和全局提前量场景均在等待首发时累计保存 7 次，到发单时共 8 次。

```bash
node --test src/schedulerContract.test.ts src/snipe.test.ts src/prefetch.test.ts src/requestObservation.test.ts src/replay.test.ts src/reviewSummary.test.ts
```

同日用 Node 的 `monitorEventLoopDelay` 以 1 毫秒分辨率测量本机对话并发。每组同时运行 8 个独立会话，模拟模型等待 15 毫秒后返回定时草稿。每轮预热 2 组再测 50 组，改造前后交替各跑 5 轮，每版共 2000 条对话。各轮 P95 的中位数均为 4.106 毫秒，P99 的中位数由 5.779 变为 6.099 毫秒。该抽样只反映本机事件循环延迟，无法据此判断真实网络耗时或抢场成功率。

### Linux 隔离验证（2026-12-30）

本次在 Debian Linux 6.1 ARM64 虚拟机上验证了调度、校时、持久化和异常恢复。虚拟机使用 Node 24.14.1、2 个虚拟 CPU 和 2 GiB 内存，只保留回环网络。没有挂载宿主目录或导入真实配置、登录态、任务及订单。

- 核心测试 292 项通过。另有 77 项网页测试在 UTC 和东八区各运行一次，合计 369 个不同用例、446 次执行，全部通过。
- 使用 ext4 虚拟盘跨两次开机核对。强制终止持有执行权的模拟进程后，网页服务和命令行都不能直接接管。复核后，等待任务的标识、时间、候选顺序和金额上限保持不变。过期或建单结果不明的任务停止，支付结果不明的订单没有重放。
- 在另一块虚拟盘上登记临时观察，重启后起止时刻和下一检查时间一致。手动停止后状态保留，原模拟凭据未修改。进度文件权限为 `0600`。
- 用真实定时器和本地模拟时间源分别制造快、慢 10.2 秒的偏差。144 个样本中包含 56 个高延迟样本，8 轮校时后的偏差均在 1 毫秒以内。48 次短等待相对模拟目标的误差为 −0.972 至 +0.120 毫秒。没有测量真实云端网络延迟或请求到达时间。

在隔离的 Linux 副本中可复跑以下项目测试。上面的跨开机和定时器测量为单独实验。

```bash
node --test src/schedulerContract.test.ts src/scheduler.test.ts src/snipe.test.ts src/prefetch.test.ts src/requestObservation.test.ts src/replay.test.ts src/reviewSummary.test.ts src/executionOwnership.test.ts src/reviewExecution.test.ts src/tokenWatch.test.ts src/loginState.test.ts
for zone in UTC Asia/Shanghai; do
  TZ="$zone" node --test src/web.test.ts src/agentSessionWeb.test.ts src/agentStreamWeb.test.ts src/bookingPageContract.test.ts
done
```

云端迁移时应保留单个订场执行实例和持久化数据目录。[执行权保护](scheduler.md)只覆盖同一数据目录。本次未验证跨主机接管、突然断电、云端登录授权或真实支付。

## 提交前检查与 CI

| 命令 | 检查内容 |
|---|---|
| `npm run typecheck` | 按 [tsconfig.json](../tsconfig.json) 检查全部 `src/**/*.ts`，再用 [checkJs](../tsconfig.web.json) 和 [接口声明](../web-types.d.ts) 检查 `public/tasks.js`。其他页面脚本暂由离线测试覆盖 |
| `npm test` | 全量离线测试 |
| `npm run eval` | [离线场景评测](evals.md) |

只有类型检查需要先执行 `npm ci`，安装 `typescript` 和 `@types/node` 两个开发依赖。启动服务、命令行、测试和评测仍然不需要安装任何依赖。

[CI](../.github/workflows/ci.yml) 在推送到 `main`、拉取请求和手动触发时运行。Ubuntu 上的 Node 22.18（`engines` 下限）和 24 都执行上面三项检查、准点专项和默认包解压启动。Node 24 还在 UTC 与东八区分别运行网页测试。macOS 和 Windows 分别验证原生启动脚本及端口检测。

CI 仅使用合成数据，不读取个人配置或真实预约记录，不调用场馆、模型或 MCP 服务。打包验证只针对默认包，不生成含个人数据的完整分发包。真实系统通知和提示音不在验证范围内。

更新开发依赖时加 `--registry=https://registry.npmjs.org/`，避免把本机配置的私有源地址写进 `package-lock.json`，否则 CI 无法安装。

## 调试工具循环

[模块隔离测试](../src/modules.test.ts) 在临时目录里只复制通用服务、核心和笔记模块，使用模拟模型与虚构笔记，验证没有订场代码时也能独立查询。另一个临时目录同时启用两种业务，检查默认入口和工具隔离。不要为了测试切换正在执行任务的本机配置。

[agent.test.ts](../src/agent.test.ts) 用 `fixture()` 注入固定时间、模拟模型和虚构场次。可以从「同一条件够两块生成订场草稿，不足生成捡漏草稿」这个用例开始，分别查看首轮工具清单、第二轮的 `tool_call_id` 和最终返回对象。

- 验证正常路径时，同时断言选场顺序、数量、价格单位、实际读取次数和允许的后续工具。
- 验证异常路径时，覆盖不完整窗口、非法字段、并行调用、重复 ID 和未授权的交易请求。确认不会把订单标识、原始库存和场馆登录信息送入模型。
- [web.test.ts](../src/web.test.ts) 在隔离的页面环境中检查确认、旧草稿失效和结果未知时的提示。[server.test.ts](../src/server.test.ts) 用临时目录和模拟场馆检查实际路由。

## 对照重构前后

对相同的时间、配置、用户消息、工具调用和模拟库存，比较每轮模型请求、助手返回值及错误提示。覆盖无卡价、部分库存和多轮改参等反例。重构前后的工具名称、参数、顺序、交易授权与原有数据格式都应保持一致。

本地离线测试检验程序如何处理指定模型输出，无法证明真实模型总能理解用户意图。测试不需要真实密钥、登录态、订单或任务文件。不要用真实下单来验证重构。
