# 离线测试指南

在项目根目录运行下表中的命令。项目直接使用 Node 测试运行器，`npm test` 匹配 `src/*.test.ts`。新增测试仍放在这一层，确保全量命令能发现它们。

| 修改范围 | 先运行 |
|---|---|
| 通用工具循环与订场适配 | `node --test src/core.test.ts src/agent.test.ts` |
| 普通问答、强制工具调用和页面展示 | `node --test src/coreHybrid.test.ts src/agentHybrid.test.ts src/agentSessionWeb.test.ts src/models.test.ts` |
| 多轮闲聊、逐句输出、中断和恢复 | `node --test src/agentChat.test.ts src/coreStream.test.ts src/agentStream.test.ts src/agentStreamWeb.test.ts` |
| [工具注册、写操作授权和工作流引擎](modules.md#通用基座接口) | `node --test src/registry.test.ts src/permission.test.ts src/workflowEngine.test.ts` |
| [条件分支](workflow.md)、[首轮核对与跨轮草稿](session.md) | `node --test src/workflow.test.ts src/semantics.test.ts src/session.test.ts src/agentSessionWeb.test.ts` |
| [订场偏好](preferences.md) | `node --test src/preferences.test.ts src/preferencesIntegration.test.ts src/preferencesContinuity.test.ts` |
| [多模型](models.md)、[追踪](tracing.md)与查看页面 | `node --test src/models.test.ts src/trace.test.ts src/traceViewer.test.ts` |
| [外部只读工具](mcp.md) | `node --test src/mcp.test.ts src/assistantWeb.test.ts` |
| [对外的只读 MCP 服务](mcp-server.md) | `node --test src/mcpServer.test.ts` |
| [离线场景评测](evals.md) | `npm run eval` |
| [真实模型评测](evals-live.md)的程序本身 | `node --test src/evalLive.test.ts` |
| 打包脚本 | `node --test src/pack.test.ts` |
| 模块开关、笔记和通用聊天页 | `node --test src/modules.test.ts src/knowledge.test.ts src/assistantWeb.test.ts` |
| 工具定义、权限、模型协议 | `node --test src/agent.test.ts` |
| 助手、网页、HTTP 联动 | `node --test src/agent.test.ts src/web.test.ts src/server.test.ts` |
| 选场和时间 | `node --test src/select.test.ts src/util.test.ts` |
| 建单、支付及任务恢复 | `node --test src/domain.test.ts src/scheduler.test.ts src/schedulerContract.test.ts src/snipe.test.ts` |
| 库存预取及复盘 | `node --test src/prefetch.test.ts src/replay.test.ts src/reviewSummary.test.ts` |
| 全量回归 | `npm test` |

## 提交前检查与 CI

| 命令 | 检查内容 |
|---|---|
| `npm run typecheck` | 按根目录 [tsconfig.json](../tsconfig.json) 严格检查全部 `src/**/*.ts`，不产出文件；`public/` 不在范围内 |
| `npm test` | 全量离线测试 |
| `npm run eval` | [离线场景评测](evals.md) |

只有类型检查需要先执行 `npm ci`，安装 `typescript` 和 `@types/node` 两个开发依赖。启动服务、命令行、测试和评测仍然不需要安装任何依赖。

[CI](../.github/workflows/ci.yml) 在推送到 `main`、拉取请求和手动触发时运行，用 Ubuntu 上的 Node 22.18（`engines` 下限）和 24 依次执行 `npm ci` 和上面三条命令。CI 只读仓库，不使用 secrets、本机配置或 `data/`，也不访问场馆、模型和 MCP 服务；macOS 的通知和提示音不在验证范围内。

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
