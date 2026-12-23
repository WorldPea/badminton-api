# 任务调度

[Scheduler](../src/scheduler.ts) 管理服务进程中的任务。网页关闭后任务仍由该进程执行。助手只负责在用户提交前整理参数。

| 入口 | 执行过程 | 停止条件 |
|---|---|---|
| 即时订场 `bookNow()` | 对确认的组合复查库存和冲突，进入建单流程 | 建单成功、拒绝或结果未知 |
| 定时抢场 `create()` | 按 `releaseAt` 等待，符合条件的极速任务先走 `runSnipe()`，需要时回到轮询 | 命中、到达期限、取消或发生不可继续的异常 |
| 捡漏 `create()` | 立即轮询，按窗口剔除过期时段，登录失效时暂停 | 命中、到达 `until`、无有效窗口或取消等 |

## 调度与执行的分工

[TaskSchedule](../src/core/schedule/index.ts) 只依赖 Node 文件系统和路径模块。它管理任务集合、状态、取消检查、分段等待、启动保护和文件读写。同一实例内，任务从开始等待到执行退出都占用自己的 ID，再次调用 `launch()` 不会启动第二份执行。这个保护不跨进程。

[Scheduler](../src/scheduler.ts) 继承 `TaskSchedule<Task>`，保留原有的对外入口。它决定何时预检、预热、校时、发单，以及能否恢复、取消或换场。同日同账号的互斥、建单与支付授权、通知和复盘都在这一层。即时单在提交前才加入任务集合并同步写入在途标记，不走后台启动流程。

`remove()` 只清理已结束的任务，等待中和运行中的任务须先 `cancel()`。建单或支付结果未知的任务，要传入用户已核对的确认才能移除。本进程查单得知订单已支付或已关闭后，不再算未知，这个判断只存在内存中，不改任务文件。有订单号且日期未过的记录只是隐藏，仍拦截同日重复建单。

等待结束后、改为运行中之前会再查一次任务是否已取消。拆分前没有这一步，在 `create()` 返回后的同一调用栈中取消时，任务会被改回运行中并继续建单。

## 保存与恢复

`create()` 先保存任务再启动执行。重启时只检查等待中和运行中的任务，按以下顺序处理。

1. 已有订单号时保留原单，标为支付待核对。没有订单号但有 `creatingAt` 时停止，提示核对建单结果。
2. 自动建单任务缺少绑定账号时停止。执行前还会重新检查当前账号和扣卡配置。
3. 捡漏按原 `until` 恢复，不延长截止。定时任务按原期限判断是否错过执行窗口。

任务文件 `data/tasks.json` 仍是按创建时间倒序排列的数组。先校验并装入全部记录，再逐个执行恢复判断。写入先生成同目录的 `tasks.json.tmp`（权限 `0600`），再改名替换。保留旧记录的未知字段，缺少 `mode` 时按定时任务处理，缺少 `snipeMarginMs` 时沿用全局策略。每个任务保留最近 60 条事件日志，捡漏的最近 30 条查询流水只存在内存中。具体订单和扣款保护见 [交易保护](transaction.md)。

## 时间与复盘

### 准点狙击时序（泳道图）

```mermaid
sequenceDiagram
    participant User as 用户 / 网页
    participant Sched as Scheduler + TaskSchedule
    participant Clock as ServerClock
    participant Snipe as runSnipe / Prefetch
    participant API as 场馆 MTOP 网关 (H2)
    participant Replay as Replay 复盘

    User->>Sched: 提交已授权任务 create()
    Sched->>Sched: 保存 tasks.json（waiting）并启动等待

    Note over Sched,API: 开售前 5 分钟（T−5m）
    Sched->>API: 预检登录态（失效则通知并每 30s 重试）

    Note over Snipe,API: 开售前 90 秒（T−90s）
    Snipe->>API: 查整页矩阵列出库存为 1 的候选
    Snipe->>API: 并发询储值卡价（最多 3 组）

    Note over Clock,API: 开售前 60 秒 & 15 秒（T−60s / T−15s）
    Clock->>API: mtop.common.gettimestamp 校时（12 + 4 次）并 H2 PING 保活

    Note over Snipe,API: 开售前 10 秒（T−10s，单场任务）
    Snipe-->>API: 独立连接异步复核库存（不阻塞首发）

    Note over Sched,API: 到达开售时刻（T0，按服务器时间 + snipeMarginMs）
    Sched->>Sched: 同步落盘 creatingAt（在途标记）
    Snipe->>API: 串行首发 createOrder()

    par T0 ~ T+15s 独立连接库存预取
        Snipe-->>API: 间隔 ≥600ms 预取最新库存（最多 25 次）
    and 串行处理建单响应
        alt 明确无库存 / 锁失败
            Snipe->>API: 优先用最新合格快照重选并补发（不并发）
        else 建单成功返回 orderId
            Snipe->>API: 仅在授权扣卡且卡价合格时调 payByCard()
        else 超时 / 回包不明 / 缺 orderId
            Snipe->>Sched: 立即停止，绝不重试，标记结果未知待核对
        end
    end

    Sched->>API: 提前结束时 T+1s / T+10s 补采两次只读库存
    Sched->>Replay: 写入脱敏 .jsonl 与中文 .md 复盘报告
```

- [日期函数](../src/shared/time.ts) 按场馆时区计算开售与截止时刻。普通任务的等待使用本机时间，准点路径使用 [ServerClock](../src/clock.ts) 校时。两种等待方法的实现不同。
- [准点备单](../src/snipe.ts) 保留候选顺序，建单串行执行。[库存预取](../src/prefetch.ts) 只负责读取快照，不能触发建单。复盘时应区分预取发出、查询成功和后续实际采用。
- [Replay](../src/replay.ts) 写入脱敏事件，[reviewSummary()](../src/reviewSummary.ts) 生成报告。重复库存按页码、页大小及 `sameAs` 指向的接收时刻查回原快照。
- `creatingAt` 在发送前落盘。请求开始、网关到达、订单创建和收到回复是不同事件，未观测到的时间保留未知。

### 首发路径对照

下表按拆分前 / 拆分后列出单候选、预检和校时一次通过、首发后不补发的结果。按分支统计 `runSnipe()` 直接执行的 `await`，不展开被调用函数内部的循环。一次落盘指一次 `tasks.json` 临时文件写入并改名，使用合成任务实测。最后三行是互斥的收尾分支。

| 阶段 | `await` 旧 / 新 | 落盘旧 / 新 |
|---|---|---|
| 注册任务，进入狙击前 | 0 / 0 | 1 / 1 |
| 等待各阶段 4 次、预检 1 次、读取客户端 2 次、备单 1 次、校时 2 次 | 10 / 10 | 6 / 6 |
| 等待首发、执行 `fireChain()` 至返回 | 2 / 2 | 1 / 1 |
| 成功建单，未授权扣卡 | 1 / 1 | 4 / 4 |
| 成功建单，扣卡响应超时 | 2 / 2 | 5 / 5 |
| 建单返回冷却限流，结果未知 | 0 / 0 | 2 / 2 |

两版从服务器时钟等待返回到首次调用 `api.createOrder()` 之间都没有异步等待、定时器或其他请求，只有一次同步保存 `creatingAt`。并行的库存复核仍在开售前 10 秒触发，不阻塞首发。假时钟验证的是调用顺序与目标时刻，无法测量实际网络延迟。

## 接入新的执行器

1. 用 `ScheduledTask` 加上业务字段定义任务类型，继承 `TaskSchedule<任务类型>`。构造时通过 `super` 提供独立的 `tasksPath`、相对等待 `sleep`、绝对时刻等待 `waitUntil` 和可选的 `onEvent`。业务依赖就绪后调用一次 `restore()`，它可能立即启动任务。
2. 实现同步的 `recover(task)`。可安全继续时返回 `true`，其余情况记录终态并返回 `false`。新任务由业务入口校验并生成，初始状态为 `waiting`，先 `register(task)` 保存成功，再 `launch(task)`。
3. 在 `run(task)` 中用 `sleepUntil(task, 时刻)` 等待，返回 `false` 时退出。开始执行时调用 `markRunning(task)`，异步调用返回后和产生外部影响前检查 `alive(task)`。用 `setResult(task, 状态, 消息)` 更新内存，再用 `note(task, 日志)` 写日志、保存并触发事件。需要单独持久化时调用 `save()`。
4. 可通过 `assertCancellable` 抛错阻止取消，通过 `onCancelled` 记录取消结果。执行退出后由可选的 `afterRun` 收尾，实现 `onRunError` 处理执行或收尾时未捕获的异常。调度层不自动重试。

用假时钟、假接口和临时任务文件验证执行器。订场行为的对照用例见 [schedulerContract.test.ts](../src/schedulerContract.test.ts)，可运行 `node --test src/schedulerContract.test.ts`。
