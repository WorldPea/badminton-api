# 项目架构

从 [README](../README.md) 了解启动方式。从这里定位一次请求由谁接收、在哪一步读取场馆数据、何时可能产生订单。

```mermaid
flowchart TD
    Web["订场页面或通用聊天页"] --> HTTP["HTTP 入口 · server.ts"]
    HTTP --> Registry["已启用的业务 · modules.ts"]
    Registry -->|badminton| Booking["订场模块"]
    Registry -->|knowledge| Notes["笔记模块"]
    Registry -->|mcp| MCP["MCP 助手 · modules/mcp.ts"]
    Booking -->|对话消息| Session["草稿与跨轮修改 · agent/session.ts"]
    Session -->|需要模型判断| Agent["订场助手 · agent/index.ts"]
    Session -->|只改已识别条件| Web
    Agent --> Policy["工作流和工具权限 · workflow.ts / policy.ts"]
    Agent -->|普通问答允许首轮文字回复| Core["通用模型通信与工具循环 · core"]
    Policy -->|业务请求必须选工具| Core
    Notes --> Core
    MCP --> Core
    MCP -->|发现工具、校验参数、只读调用| Remote["指定的 MCP 服务器"]
    MCP -->|文本结果| Web
    Core -.-> Trace["可选的脱敏追踪"]
    Core <-->|Chat Completions| Model["模型服务"]
    Notes -->|本地只读| Files["notes.local/"]
    Agent -->|注入的 matrix 和 quote| Reads["库存与报价 · domain.ts"]
    Agent -->|普通回答、追问、视图或草稿| Web
    Agent --> Select["纯选场算法 · select.ts"]
    Booking -->|用户提交订场或任务| Scheduler["调度器 · scheduler.ts"]
    Scheduler --> Normal["即时与轮询 · domain.ts"]
    Scheduler --> Fast["准点备单与建单 · snipe.ts"]
    CLI["命令行 · cli.ts"] --> Normal
    Normal --> Select
    Fast --> Select
    Normal --> API["场馆接口 · api.ts"]
    Fast --> API
    Reads --> API
    API --> Transport["mtop.ts / transport.ts"]
    Scheduler -.-> Replay["复盘 · replay.ts / reviewSummary.ts"]
```

服务启动时只加载配置中启用的业务。一次对话请求只使用一个模块的工具和上下文。订场确认卡由用户提交后才会产生独立交易请求，调度器运行时不依赖模型。模块配置和接入步骤见 [模块开发](modules.md)。

## 从哪里开始读

| 要追踪的行为 | 起点 | 下一步 |
|---|---|---|
| 一句话生成捡漏草稿 | [页面 chat()](../public/agent.js) | [工具循环](../src/agent/loop.ts) 和 [工具策略](../src/agent/policy.ts) |
| 只改间隔，保留其他条件 | [短期会话](session.md) | [订场草稿](../src/agent/session.ts) 和[偏好](preferences.md) |
| 查询外部工具 | [MCP 助手](mcp.md) | [连接与调用](../src/mcp/client.ts) 和[参数检查](../src/mcp/schema.ts) |
| 选择模型和定位故障 | [多模型配置](models.md) | [执行追踪](tracing.md) 和[离线评测](evals.md) |
| 同一块场能否打满两小时 | [选场算法](../src/select.ts) | 看 [选场说明](booking.md) 中的缺格反例 |
| 任务重启后是否继续 | [Scheduler 构造函数](../src/scheduler.ts) | 对照 [任务恢复规则](scheduler.md) |
| 订单已创建但扣款未确认 | [placeOrder()、payByCard()](../src/domain.ts) | 按 [交易保护](transaction.md) 核对原单 |
| 改代码后验证行为 | [测试脚本](../package.json) | 按 [测试指南](testing.md) 选择离线用例 |

## 运行边界

- [服务入口](../src/server.ts) 加载启用的模块并监听端口。启用 [订场模块](../src/modules/badminton.ts) 时会创建调度器并恢复本地任务。调试订场对话时直接导入 [Agent 入口](../src/agent/index.ts)，注入模拟模型和场馆读取函数。
- [CLI](../src/cli.ts) 独立运行，和网页共用部分预约逻辑。服务进程内的重复建单保护不能协调独立 CLI 和小程序的操作。
- [订场配置](../src/config.ts) 负责场馆配置、凭据和订单记录。[通用核心](../src/core/index.ts) 单独读取根目录的 `agent.local.json`。模型密钥不通过网页配置。
- [日期计算](../src/shared/time.ts) 只处理时间与日期。[通用工具](../src/util.ts) 保留旧的时间函数导出，并提供终端输出、通知等能力。
