# 项目架构

从 [README](../README.md) 了解启动方式。从这里定位一次请求由谁接收、在哪一步读取场馆数据、何时可能产生订单。

```mermaid
flowchart TD
    Web["订场页面或通用聊天页"] --> HTTP["HTTP 入口 · server.ts"]
    HTTP --> Registry["已启用的业务 · modules.ts"]
    Registry -->|badminton| Booking["订场模块"]
    Registry -->|knowledge| Notes["笔记模块"]
    Registry -->|mcp| MCP["MCP 助手 · modules/mcp.ts"]
    Booking -->|多轮普通问答| Chat["独立聊天历史与逐句校验"]
    Chat --> Core
    Booking -->|对话消息| Session["草稿与跨轮修改 · agent/session.ts"]
    Session -->|需要模型判断| Agent["订场助手 · agent/index.ts"]
    Session -->|只改已识别条件| Web
    Agent --> Policy["工作流和工具权限 · workflow.ts / policy.ts"]
    Policy --> RegistryTools["工具注册与参数校验 · core/registry.ts"]
    RegistryTools --> Core["通用模型通信与工具循环 · core"]
    Core -.->|只记录脱敏事件| Viewer["追踪文件 · 独立查看器读取"]
    ReadOnly["独立只读 MCP 服务"] -->|场馆和库存查询| API
    Notes --> Core
    MCP --> Core
    MCP -->|发现工具、校验参数、只读调用| Remote["指定的 MCP 服务器"]
    MCP -->|文本结果| Web
    Core <-->|Chat Completions| Model["模型服务"]
    Notes -->|本地只读| Files["notes.local/"]
    Agent -->|注入的 matrix 和 quote| Reads["库存与报价 · domain.ts"]
    Agent -->|普通回答、追问、视图或草稿| Web
    Agent --> Select["纯选场算法 · select.ts"]
    Booking -->|用户提交| Write["按次授权 · core/permission.ts"]
    Write --> Scheduler["订场执行 · scheduler.ts"]
    Scheduler --> Schedule["调度与恢复 · core/schedule"]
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

[只读 MCP 服务](mcp-server.md)、[追踪查看器](tracing.md)和[真实模型评测](evals-live.md)各自独立启动。启动订场网页不会自动开启这些程序。

## 本期目录边界

订场模块的 HTTP 路由和工厂在 [modules/badminton/index.ts](../src/modules/badminton/index.ts)，对话、工具和草稿核对在同目录的 [agent/](../src/modules/badminton/agent/index.ts)。`src/agent.ts`、`src/agent/index.ts` 和 `src/modules/badminton.ts` 保留兼容导出。启动命令、项目根目录的配置文件和 `data/` 中的任务路径不变。

[通用核心](../src/core/index.ts)负责模型通信、工具调用、工作流和授权。[通用调度](../src/core/schedule/index.ts)负责任务存储、恢复和等待，[订场调度器](../src/scheduler.ts)保留选场、开抢、建单和支付的业务判断。选场算法、交易执行、极速抢场、网络通信和配置存储仍在 `src/` 原路径。

后续可将订场领域逻辑、调度执行和基础设施分别归入 `modules/badminton/` 下的 `domain/`、`scheduler/` 和 `infrastructure/`。最终验收目标是移除订场目录及其注册项后，通用核心、笔记和 MCP 助手仍可独立运行。当前可用[模块测试](../src/modules.test.ts)和 [MCP 测试](../src/mcp.test.ts)验证其他业务在没有订场实现时的运行情况。

## 从哪里开始读

| 要追踪的行为 | 起点 | 下一步 |
|---|---|---|
| 一句话生成捡漏草稿 | [页面 chat()](../public/agent.js) | [工具循环](../src/modules/badminton/agent/loop.ts) 和 [工具策略](../src/modules/badminton/agent/policy.ts) |
| 只改间隔，保留其他条件 | [短期会话](session.md) | [订场草稿](../src/modules/badminton/agent/session.ts) 和[偏好](preferences.md) |
| 查询外部工具 | [MCP 助手](mcp.md) | [连接与调用](../src/mcp/client.ts) 和[参数检查](../src/mcp/schema.ts) |
| 选择模型和定位故障 | [多模型配置](models.md) | [执行追踪](tracing.md) 和[离线评测](evals.md) |
| 同一块场能否打满两小时 | [选场算法](../src/select.ts) | 看 [选场说明](booking.md) 中的缺格反例 |
| 任务重启后是否继续 | [Scheduler 构造函数](../src/scheduler.ts) | 对照 [任务恢复规则](scheduler.md) |
| 订单已创建但扣款未确认 | [placeOrder()、payByCard()](../src/domain.ts) | 按 [交易保护](transaction.md) 核对原单 |
| 改代码后验证行为 | [测试脚本](../package.json) | 按 [测试指南](testing.md) 选择离线用例 |

## 运行边界

- [服务入口](../src/server.ts) 加载启用的模块并监听端口。启用 [订场模块](../src/modules/badminton/index.ts) 时会创建调度器并恢复本地任务。调试订场对话时直接导入 [Agent 入口](../src/modules/badminton/agent/index.ts)，注入模拟模型和场馆读取函数。
- [CLI](../src/cli.ts) 独立运行，和网页共用部分预约逻辑。服务进程内的重复建单保护不能协调独立 CLI 和小程序的操作。
- [订场配置](../src/config.ts) 负责场馆配置、凭据和订单记录。[通用核心](../src/core/index.ts) 单独读取根目录的 `agent.local.json`。模型密钥不通过网页配置。
- [日期计算](../src/shared/time.ts) 只处理时间与日期。[通用工具](../src/util.ts) 保留旧的时间函数导出，并提供终端输出、通知等能力。
