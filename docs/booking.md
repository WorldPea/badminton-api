# 选场和金额单位

## 从库存到可提交组合

[select.ts](../src/select.ts) 负责选场。它接收库存数据和选场计划，不调用场馆接口。

1. `isBookable()` 要求库存为 1、已开售、未锁定、未过期且没有本人订单。开售前备单用 `isPreSellable()`，不检查开售标记。
2. `tileCourt()` 用同一场地首尾相接的格子覆盖整个窗口，允许一个两小时合并格。缺格、重复场次标识或无效价格都会使该场地不合格。
3. 普通计划按时段和场地顺位选取。需要两块时，必须在同一时段凑齐两块。周末双场优先及指定整单分别走 `flexSelections()`、`choiceSelections()`，只在对应计划内生效。
4. [助手的库存检查](../src/modules/badminton/agent/inventory.ts) 对用户指定的每个场地检查数据完整性，再调用 `select()`。普通计划先按顺位选择，再比较整单原价和预算。

例如要求 14–16 点两块场，B7 两小时都有，B6 只有前一小时，B4 只有后一小时。即使合计有四个场地小时，仍然只有 B7 满足要求。若 B6 的后一格在响应中缺失，则不能认定它已售罄。

## 跨模块单位

| 位置 | 字段 | 单位和含义 |
|---|---|---|
| 模型工具参数、网页表单、助手草稿 | `maxPrice` | 元，整单原价上限 |
| 网页交易请求 | `maxCardPayment` | 元，本次另行确认的扣卡上限 |
| 配置、调度任务、交易逻辑 | `maxPrice`、`maxCardPayment` | 分，内部整数金额 |
| 助手返回给页面的库存 | `totalPrice`、`cardPrice` | 分，原价和整单卡价 |
| 送回模型的工具摘要 | `totalYuan`、`cardYuan` | 元，按需提供 |
| 捡漏间隔 | `intervalSeconds` → `intervalMs` | 模型输入秒，草稿与任务使用毫秒 |

模型输入由 [makeDraft()](../src/modules/badminton/agent/draft.ts) 校验，库存汇总由 [订场助手](../src/modules/badminton/agent/loop.ts) 转换，提交金额由 [bookingOptions()](../src/modules/badminton/index.ts) 再次校验并换算成分。比如原价上限 500 元对应任务中的 50000 分。卡价试算不包含扣卡授权。

涉及时间的计算见 [shared/time.ts](../src/shared/time.ts)，涉及金额授权的检查见 [交易保护](transaction.md)。
