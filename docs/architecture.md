# 项目架构

从 [README](../README.md) 了解启动方式。从这里定位一次请求由谁接收、在哪一步读取场馆数据、何时可能产生订单。

```mermaid
flowchart TD
    Web["网页 · app.js / tasks.js / agent.js"] --> HTTP["HTTP 入口 · server.ts"]
    HTTP -->|对话消息| Agent["Agent · agent/index.ts"]
    Agent <-->|仅工具协议| Model["模型服务"]
    Agent -->|注入的 matrix 和 quote| Reads["库存与报价 · domain.ts"]
    Agent -->|追问、视图或草稿| Web
    Agent --> Select["纯选场算法 · select.ts"]
    HTTP -->|用户提交订场或任务| Scheduler["调度器 · scheduler.ts"]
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

图中 Agent 返回网页的结果经同一个 HTTP 请求传递。点击确认卡才会产生另一个请求。网页原有表单也可以直接提交，调度器运行时不依赖模型。

## 从哪里开始读

| 要追踪的行为 | 起点 | 下一步 |
|---|---|---|
| 一句话生成捡漏草稿 | [页面 chat()](../public/agent.js) | [工具循环](../src/agent/loop.ts) 和 [工具策略](../src/agent/policy.ts) |
| 同一块场能否打满两小时 | [选场算法](../src/select.ts) | 看 [选场说明](booking.md) 中的缺格反例 |
| 任务重启后是否继续 | [Scheduler 构造函数](../src/scheduler.ts) | 对照 [任务恢复规则](scheduler.md) |
| 订单已创建但扣款未确认 | [placeOrder()、payByCard()](../src/domain.ts) | 按 [交易保护](transaction.md) 核对原单 |
| 改代码后验证行为 | [测试脚本](../package.json) | 按 [测试指南](testing.md) 选择离线用例 |

## 运行边界

- [服务入口](../src/server.ts) 创建调度器并监听端口。导入该文件会加载本地任务。调试对话时直接导入 [Agent 入口](../src/agent/index.ts)，注入模拟模型和场馆读取函数。
- [CLI](../src/cli.ts) 独立运行，和网页共用部分预约逻辑。服务进程内的重复建单保护不能协调独立 CLI 和小程序的操作。
- [配置模块](../src/config.ts) 负责本地业务配置、场馆凭据和订单记录。[模型客户端](../src/agent/client.ts) 单独读取根目录的 `agent.local.json`。模型密钥不通过网页配置。
- [日期计算](../src/shared/time.ts) 只处理时间与日期。[通用工具](../src/util.ts) 保留旧的时间函数导出，并提供终端输出、通知等能力。
