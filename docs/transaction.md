# 交易保护

## 谁可以提交

```mermaid
sequenceDiagram
    participant LLM as 模型与受限工具
    participant Page as 网页确认卡
    participant Gate as bookingOptions + defineWrite
    participant Sched as Scheduler
    participant API as 场馆接口

    rect rgba(59, 130, 246, 0.12)
        Note over LLM,Gate: 模型受限范围（runForModel / AsyncLocalStorage）
        LLM->>LLM: 仅可调用 read / confirm 级工具查场、询价、生成草稿
        LLM--xGate: 若误调用 authorize() / execute() → assertHuman() 直接抛错拦截
        LLM-->>Page: 返回待人工确认草稿（不建单、不挂任务、不扣卡）
    end

    rect rgba(16, 185, 129, 0.12)
        Note over Page,API: 用户显式确认与一次性授权
        Page->>Gate: 用户核对勾选后提交（日期/时段/场地/maxPrice/cardPay/maxCardPayment）
        Gate->>Gate: 校验必填项与限额关系，authorize() 签发一次性 Permit
        Gate->>Sched: execute(permit) 先作废授权再进入调度（报错不可复用）
        Sched->>Sched: markCreating() 同步落盘在途标记（写盘失败则中止不发请求）
        Sched->>API: createOrder()
        alt 平台明确拒单
            API-->>Sched: 明确业务错误 → 仅按已授权候选重选或结束
        else 成功返回 orderId
            API-->>Sched: 返回 orderId → 仅授权扣卡且卡价合格才调 payByCard()
        else 超时 / 响应不明 / 缺 orderId
            API-->>Sched: 立即停止、绝不重试，提示去小程序核对原单
        end
    end
```

助手只能准备方案。[页面 run()](../public/agent.js) 从当前卡片读取授权，经 [confirmBooking()](../public/app.js) 校验后提交。服务端在 [bookingOptions()](../src/modules/badminton/index.ts) 复核金额、扣卡条件和账号，换成一次性授权后才能执行。

| 用户选择 | 执行边界 |
|---|---|
| 试算 | 只查询，不锁场、不挂任务 |
| 只探路 | 会创建任务。命中后记录结果，不建单、不扣款 |
| 确认建单 | 在原价上限内尝试建单，未授权扣卡时不自动支付 |
| 另行授权扣卡 | 全局功能须开启，扣款上限不得高于原价上限。助手没有合格卡价时不改用原价建单 |

网页原有任务表单有单独的原价回退选项。不要把它的勾选状态带入助手卡片。

## 授权怎样表达

每个写操作用 [defineWrite()](../src/core/permission.ts) 声明需要哪些授权项。各项互相独立，同意其中一项不代表同意另一项。

| 写操作 | 授权项 | 请求字段 | 限额与条件 |
|---|---|---|---|
| 立即建单、挂任务 | `order` 建单 | `confirm` | `maxPrice`，不超过系统上限。须同时写明本次的日期、时段、场地和块数。立即建单必须有这一项，任务没有时只探路 |
| 同上 | `card` 扣卡 | `cardPay` | `maxCardPayment`，须同时授权建单，且不超过本次 `maxPrice` |
| 同上 | `fullPrice` 按原价建单 | `allowFullPrice` | 没有合格卡价时才用到。未授权扣卡时默认按原价建单、自行付款 |
| 取消未付订单 | `order` | `orderId`、`action: 'close'` | 订单须仍为待支付 |
| 退款 | `order`、`refund` | `orderId`、`action: 'refund'`、`subOrderIds`、`refundMoney`、`refundItems` | 子单、总额、逐笔金额（分）须与实时查询一致 |
| 取消任务 | `task` | `id` | 建单请求已发出的任务不能取消 |
| 移除任务 | `task`、`verified` 已核对 | `id`、`verified` | 只移除已结束的任务。建单或支付结果未知时必须有 `verified` |

- 授权只来自用户本次提交的请求。调度器收到的 `confirm`、`cardPay`、`maxCardPayment` 和 `allowFullPrice` 全部取自授权单，不直接读取请求内容。
- `confirm: true` 时，时段、场地、块数和原价上限缺任何一项都在签发前拒绝，不用本机默认计划或系统上限补。指定组合的任务由 `choices` 写明前三项。只探路的任务和试算仍可使用默认值。
- 取消和退款提交的是确认框里展示的内容。服务端在写入前查一次实时状态，动作、子单或金额有任何不同就停止，要求重新核对，不会改做另一种动作。只传 `orderId` 的旧页面仍可关闭未付订单，但不能退款。
- 页面提交的 `refundItems` 每项含 `subOrderId` 和 `refundMoney`。单笔请求可沿用唯一编号和总额。多笔缺少明细时须刷新页面重新预览。即使合计相同，只要有一笔金额不同也不会提交。
- 命令行 `cancel --id <订单号>` 只会关闭未付单。已付单显示预览并退出，退款时须为所有可退子单分别追加 `--refund <子单号>:<金额分>`。命令行重新查询当下状态和逐笔金额，未支付、缺笔、重复或金额变化均停止。
- 网页和命令行共用 [submitRefund()](../src/domain.ts) 核对退款回执。子单可乱序，每笔只能出现一次，金额须与提交前的可退金额一致。每笔都带退款编号、状态为 `PROCESSING` 或 `SUCCESS` 且没有失败信息时才显示受理。处理中仍需等待平台结果。
- 写接口的日期、模式、订单号、任务标识和时刻只接受字符串，提前天数只接受数字，不转换数组或对象。
- 一份授权只能执行一次。先作废再执行，报错或结果未知时也不能用它重试。页面重新提交会产生新的授权，此时由调度器核对同日任务和在途标记，拦下重复建单。
- 模型选中的工具和文字答复都在受限范围内执行，既不能签发授权，也不能使用已有授权。写操作也不能注册为模型工具。
- 这套授权只覆盖网页接口。[CLI](../src/cli.ts) 使用自己的命令行确认参数，重启后恢复的任务沿用落盘时的授权。

## 如何判断能否继续

| 事件 | 处理 |
|---|---|
| 提交前无法持久化在途标记 | 停止，不发送建单请求 |
| 平台明确拒绝本次场次 | 仅按已授权的候选顺序和当前流程的重选规则处理 |
| 建单超时、回包无法判断、缺少订单号 | 停止重试和换场，先查本人订单 |
| 已建单但无法保存订单信息 | 停止自动支付，保留核对提示 |
| 支付响应不明确 | 核对原单和扣款记录，不重复支付 |
| 退款失败、回执缺笔或重复、金额不符、状态不明确或超时 | 不显示整单受理，不自动重发。先在小程序逐笔核对，其他子单可能已经受理 |
| 移除结果未知的任务 | 用户确认已核对后才移除。没有订单号的记录移除后，不再拦截同日建单 |

服务端的 [markCreating()](../src/scheduler.ts) 在调用场馆接口前写入在途标记。若此时进程退出，无法只凭本地记录判断请求是否已送达。恢复时宁可要求核对，也不要据此重发。

普通建单和扣款分别见 [placeOrder()、payByCard()](../src/domain.ts)，准点路径见 [fireChain()](../src/snipe.ts)。校验需求变更时应同时检查两条路径。

取消任务和退款在助手中只展示预览和位置。订单最终状态以实时查单为准，建单日志和任务结束时的支付状态可能滞后。核对时请区分原价、卡报价和实际扣款。
