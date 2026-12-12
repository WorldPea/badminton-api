# 羽毛球订场成功率优化方案独立评审报告（2026-12-13 · Gemini 4 Carbon）

- **评审模型**：Gemini 4 Carbon（High 推理档，Google Antigravity）
- **评审日期**：2026-12-13
- **评审对象**：[docs/snipe-optimization-2026-12-13-review.md](./snipe-optimization-2026-12-13-review.md)
- **代码基线**：`badminton-api` `f54db10`
- **评审边界**：只读源码与文档评审，不读取个人配置/凭证/订单文件，不修改业务代码，不执行任何外部请求或真实下单

---

## 0. 总体评审结论：**修改后实施**

评审稿准确抓住了三个真问题：**① 单任务单窗口导致首选失手即踏空全场**、**② 现有 `window → court` 二维遍历会把 `A7 12–14` 排在 `B3 16–18` 前面**、**③ 准点狙击路径漏掉 `maxPrice` 校验与多入口交易互斥护栏**。

但围绕**“连续三天演练失败，核心诉求是提高接下来周末真实抢场成功率”**这一目标，原方案存在**四处关键误判与遗漏**，直接按原稿实施仍有极高踏空风险：

1. **首发时间误判**：12/10、12/11、12/12 连续三天首发 **0 次** 返回 `NOT_ON_SALE`（未开售）；唯一冲进分布式抢锁阶段的是 `12/11` 的 `T−131ms`（返回 `PIECE_USER_RESERVE_LOCK_FAILED`），而 `12/12` 退缩至 `T−36ms` 后直接退化为 `PIECE_INVENTORY_NONE`（已被扣完）。在未做 30 秒只读业务时钟校准（`sports.centre.c.common.getServerTime` vs `mtop.common.gettimestamp`）前盲目锁死 `−40ms`“作对照”，等于主动放弃第 1 枪先手。
2. **服务器响应耗时与 20 组盲狙长队列严重错配**：07:00 高峰期单次 `createOrder` 往返耗时高达 **532～2249ms（均值 ~1027ms/发）**，5 秒狙击窗口实际仅能打出 **4～5 发**。把周末 20 组候选排成单列纵队直接喂给串行盲狙链，周六前 5 发会 100% 卡死在 `B3(14–16)` 全馆独苗与 `10–12` 前排头牌 `B7..B4` 上，**第 8 顺位以后的 `12–14`（12 块满仓好场）与 `16–18` 在盲狙期触达概率接近 0%**。
3. **“实验版”在途整页查库存弊大于利（建议直接砍掉）**：全进程共用唯一一条 HTTP/2 连接（[src/transport.ts](../src/transport.ts#L182)）。在第 2 发建单在途时并发拉取 114KB 整页矩阵，会引发 TCP 层队头阻塞与主线程同步 `zlib.gunzipSync`（[src/transport.ts](../src/transport.ts#L148)）卡顿；且整页耗时 ~972ms 导致快照滞后，极易因瞬态 `lock=true` 误跳过随后解锁恢复的好场。
4. **`07:15` 未支付弃单释放窗口严重断档**：定时任务 `07:02` 退出后，按评审稿“人工开启多时段 `watch` 捡漏”，在 VIP 提前 6 天（距开场 ~150 小时 > 36 小时）条件下会命中 [src/domain.ts](../src/domain.ts#L346-L349) 的 `watchHotFrom`，直接落入 **60 秒/次（含 ±30% 抖动最长 78 秒）** 的慢轮询，且命中后还要跑前置校验与现场算卡价，必丢 `07:15` 集中回笼场。

---

## 1. 原稿第 3 节《集中决策表》逐项独立评议

| 事项 | 原稿推荐 | 独立评审结论 | 理由与修正建议 |
|---|---|---|---|
| **1. 时段与顺序** | 单任务多时段，按区域、时段、场号统一排序 | **部分赞同（需拆分盲狙与明牌阶段）** | 静态效用全序定为 `(zone[B→A], window, court)` 完全正确（仅限 `courtsNeeded === 1`）；但 **07:00 盲狙链不能照此全序连撞同一时段 6 枪**，必须限制单窗口盲狙 ≤ 2 发、总盲狙 3～4 发，未中立即切入预建索引的分页明牌快抢。 |
| **2. 首发择时** | 本轮保持 `−40ms` 原值作对照，不同时改选场与时机 | **反对** | 周末实战一年仅 52 次，不是实验室单因子方差分析。3 天 0 次 `NOT_ON_SALE` 且 `−36ms` 劣于 `−131ms`，证明 `−40ms` 偏晚或时钟源偏慢。实战前应立即用只读 `getServerTime` 测清业务机时钟差，并消除 Nagle / 在途 PING / 本机 `Date.now()` 等确定性误差。 |
| **3. 库存筛选** | 先记录下一次决策会跳过谁，离线验证；实验版在第 2 发期间并发查一次整页 | **反对（砍掉实验版）** | 单 H2 连接上并发拉 114KB 整页会阻塞建单回包并卡事件循环，且最早第 3 发才可能生效、快照陈旧易误跳瞬态锁场。改用“3～4 发短盲狙 → 串行转入复用 `prearm` 索引的 B 区单页明牌快抢”代码少一半且零连接争抢。 |
| **4. 锁失败处理** | 锁失败单独记录；已确认未成交但无库存证据时回到查库存流程 | **需修正** | 若第 1 发在 `T+376ms` 锁失败就退出盲狙去跑一次 972ms 整页查库存，等于在黄金第 1 秒自废武功白等近 1 秒！第 1～2 发遇锁失败应**立即盲补下一候选**，并将被锁场次**同区延后 2 位**（而非像现行代码踢到全场 A 区末尾）。 |
| **5. 限价和付款** | 沿用原价上限，创建任务时独立确认付款方式，报价不符不自动付 | **赞同（需补齐实现漏洞与储值卡耗时测试）** | 必须补上 `runSnipe`、`/api/book` 及去卡回退原价时的整数分 `maxPrice` 硬拦截；建议拆分 `useCardDiscount`（带卡折扣建单）与 `autoPayCard`（建单后自动扣余额），并先用售罄场零成本测清带卡是否拖慢扣库存。 |
| **6. 退订捡漏** | 首版确认无单后人工开启一个多时段捡漏，后续再考虑同任务衔接 | **反对（07:15 会因 60s 慢轮询踏空）** | VIP 提前 6 天挂 `watch` 处于 `watchHotFrom`（开场前 36h）之外，轮询间隔高达 60s。当首轮所有请求均为明确业务无货（0 次 `unknown`）时，应在同一任务内自动守完 `07:14:45–07:16:30` 高频回笼窗口（1.5s 分页 + 预装卡价直打）。 |
| **7. 截止时间** | 保持已有周末偏好，各窗口独立截止，并显示首小时风险 | **赞同** | 各窗口按自身锚点独立裁剪（如周五 11:00 仅剔除周六 `10–12`，保留下午窗口），新建任务时默认剔除已过线窗口且不提交脏手填值，逻辑严密合理。 |

---

## 2. 四大核心关注点深度剖析（源码级证据）

### 2.1 首发时间（First-Shot Timing）

将三天演练的首发记录对齐到服务端时间轴：

| 开售日 → 目标日 | 发出 `sentAt` | 网关到达 `arrivedAt` | 返回 `backAt` | 网关内耗时 `backAt - arrivedAt` | 首次结果 | 关键信号 |
|---|---|---|---|---|---|---|
| 12/10 → 12/16 | `+9ms` | 未记录（估 `+17ms`） | `+767ms` | `~750ms` | B7 `PIECE_INVENTORY_NONE` | 已售罄 |
| **12/11 → 12/17** | `−156ms` | **`−131ms`** | **`+376ms`** | **`507ms`** | B5 **`PIECE_USER_RESERVE_LOCK_FAILED`** | **已进业务锁竞争！与对手同时撞锁** |
| **12/12 → 12/18** | `−47ms` | **`−36ms`** | **`+771ms`** | **`807ms`** | B6 `PIECE_INVENTORY_NONE` | 比 12/11 晚 95ms，未进争锁直接无库存 |

1. **三天 0 次 `NOT_ON_SALE` 的核心启示**：
   [src/snipe.ts](../src/snipe.ts#L10-L15) 与 README 记录未开售/超天数早拒约 `150～200ms`，而 `12/11` 在 `T−131ms` 到达网关后在服务端执行了 `507ms` 并报抢锁失败（第二发 `T+405ms` 到达即报无库存，说明那个在 `T−131ms` 附近拿到锁的对手成功建单了）。这说明要么 **`mtop.common.gettimestamp` 与 `sports.centre` 业务机存在正向时钟差 / 单向跨地域内网延迟**，要么 **07:00 瞬时请求在 HSF 队列排队百毫秒后跨过零点（或服务端本身存在提前放行容差）**。退回 `−40ms` 已被 `12/12` 证明劣化了抢锁身位。
2. **源码中 4 处确定性的时机与分类缺陷**：
   - **`PRE_OPEN_GRACE_MS = 100` 过宽误判**（[src/snipe.ts](../src/snipe.ts#L91)、[src/snipe.ts](../src/snipe.ts#L118-L120)）：`arrivedAt < +100ms` 均被视作 `preOpen = true`。若首发在 `T−36ms ～ T+99ms` 到达并返回 `FAIL_BIZ_PIECE_LOCKED`（不命中第 118 行 `PIECE_USER_RESERVE_LOCK_FAILED`）或在 `150ms` 内快回 `LOCK_FAILED`，`classifyShot` 会返回 `'retry'` **原地重打已被对手锁住的死场**，白白浪费第 2 发。
   - **请求签名与订单体仍用未校准的本机 `Date.now()`**（[src/mtop.ts](../src/mtop.ts#L157)、[src/orderPayload.ts](../src/orderPayload.ts#L51)）：本机时钟一旦漂移，MTOP 参数 `t` 与订单 `timestamp` 会偏离服务器时钟。
   - **HTTP/2 未禁用 Nagle 算法且冲刺期不停 PING**（[src/transport.ts](../src/transport.ts#L70)、[src/scheduler.ts](../src/scheduler.ts#L393)）：`http2.connect` 未调 `s.socket?.setNoDelay(true)`，而 `keepWarm` 从 `T−60s` 每秒发 H2 PING 直至 `T+5s`。发单时刻若恰有 9 字节 PING 帧在途未收到 TCP ACK，~1KB 的建单帧（`< 1460B MSS`）会被内核 TCP 栈憋住 **1 个完整 RTT（15～40ms）**。
   - **发枪临界区未预构造首包**（[src/scheduler.ts](../src/scheduler.ts#L397-L420)、[src/snipe.ts](../src/snipe.ts#L158-L166)）：第 1 发 `OrderPayload` 与签名可在 `waitUntil(sendAt)` 前预构造，到点 0.05ms 直接写流。

### 2.2 服务器响应耗时（Server Response Latency）

1. **5 秒窗口的物理上限是 4～5 发，决胜期仅前 2 发**：
   `12/12` 五发耗时 `818 + 1716 + 1062 + 945 + 596 = 5094ms`，`12/11` 第三发单次 `2249ms`。在每秒仅能串行推进 ~1 发的硬约束下，把任何一发浪费在“已被抢空的时段”或“原地误重试锁场”上，都是致命的。
2. **带储值卡 `discountItems` 的服务端内部 RPC 耗时隐患**：
   [src/snipe.ts](../src/snipe.ts#L76) 默认带储值卡折扣建单。若服务端 `trade.order.create` 在抢场地锁**之前**先同步调用营销/储值卡微服务做资格与金额核验，高峰期多一跳内部 RPC 就可能慢 `30～150ms`。这必须通过零成本售罄场拒单对照实验立即实测确认。
3. **转入轮询兜底时白白浪费 ~1.17 秒**：
   `runSnipe` 未中落回 `grab(..., { fast: true })`（[src/scheduler.ts](../src/scheduler.ts#L262-L271)）时：
   - [src/domain.ts](../src/domain.ts#L106) `createMatrixFetcher` 首轮不知 `prearm` 已读过整页，**重新串行拉取 114KB 整页矩阵建索引（~972ms）**；
   - 命中后 `placeOrder(fast=true)`（[src/domain.ts](../src/domain.ts#L256)）**又现场串行请求一次 `cardDiscount`（~175–300ms）** 才发 `createOrder`，未复用 `prearm` 已算好的卡价。

### 2.3 候选选择（Candidate Selection）

1. **三级排序键的精确实现边界**：
   要把周六顺序排成 `B3(14–16) → B7..B2(10–12) → B7..B2(12–14) → B3(16–18) → A7..A2(12–14)`，排序键必须显式定义为 **`(zoneRank, windowRank, courtRank)`**（其中 `zoneRank`: `B = 0, A = 1, 其他 = 2`；`windowRank` 按任务 `plan.windows` 顺序；`courtRank` 按任务 `plan.courts` 顺序）。注意：**绝不能**简单将双重循环改为 `for (court) for (window)`，否则会把 `B7(16–18)` 排在 `B6(14–16)` 前面；且该跨窗口三级排序**仅适用于 `courtsNeeded === 1`**，避免破坏 `courtsNeeded >= 2` 同窗口凑场语义。
2. **20 组单列纵队在 07:00 盲狙期的饥饿效应**：
   周六 `14–16` 全场仅 `B3` 1 块可订（全馆最高热度集火点），第 2～7 顺位全是 `10–12` 的 6 块 B 场。按 5 秒最多 5 发计算，盲狙链会在 `#1 B3(14–16)` 和 `#2～#5 B7..B4(10–12)` 上耗尽全部 5 秒，导致 `10–12` 尾部的 `B3/B2` 以及 `12–14` 满仓的 12 块好场在准点阶段 **0 次触达**。

### 2.4 库存更新（Inventory Refresh）

**明确判断：原稿第 98–105 行的“实验版（第二次建单等待期间发一次整页只读查询）”不值得加入。**

- **三大技术硬伤**：
  1. **单连接队头阻塞**：[src/transport.ts](../src/transport.ts#L182) 仅维护一条 `ClientHttp2Session`。第 2 发建单在途时并发拉 114KB 整页，弱网丢包时 TCP 层队头阻塞会卡住建单响应；回包完成时同步 `zlib.gunzipSync` + `JSON.parse` 还会阻塞主线程。
  2. **时效滞后**：整页查询耗时 ~972ms，在第 2 发发出时（`T+770ms`）才发起，快回包时赶不上第 3 发，慢回包时拿到的是 500～800ms 前的陈旧快照。
  3. **瞬态锁误跳好场**（见第 3.2.3 节时间线）。
- **更优替代方案（改动少一半、零连接干扰）**：
  **不搞后台并发整页查询**，而是将 `fireChain` 改为**「3～4 发跨窗短盲狙（同窗口最多盲打 2 发）」**；若前 3～4 发均报无货（约 `T+2.0s`），立刻串行切入**复用 `prearm` 场地索引与卡价字典的分页明牌快抢**——先用 ~250ms 查 B2–B7 单页（`pageNo=2, pageSize=6`，仅 6 块场 ~30KB），看清全部 4 个时段实时 `inventory === 1 && !lock` 的最高优存活场，0ms 取预计算卡价直发 `createOrder`。

---

## 3. 专项核查：数据边界、三个反例与首发假设判据

### 3.1 数据不能支持的结论与版本差异

1. **只读查询返回有货 ≠ 写单来得及成交**（原稿第 58–68 行）：
   `12/11` 只读分页在 `+1000 / +1318ms` 看到 `A3` 仍有 `inventory = 1`，反映的是服务端 `~+1100ms` 的读快照（此时可能已有竞争者的 `createOrder(A3)` 在 HSF 队列排队执行中）。我方若在 `+1123ms` 才发出写单，加上 500～1000ms 的高峰期写处理耗时，到达扣库存节点已是 `+1650～+2100ms`，不能将历史只读快照直接折算为写单可节省的可成交时间。
2. **基线 `f54db10` 在周末 20 组规模下的未测风险**（原稿第 69、93 行）：
   - `prearm`（[src/snipe.ts](../src/snipe.ts#L75-L77)）当前对全部候选做无限制 `Promise.all` 并发询价。此前演练最多仅 6 组，周末扩至 20 组后会在 `T−90s` 瞬时并发轰出 21 个请求；若遇 `c` 令牌续期（[src/mtop.ts](../src/mtop.ts#L217)），20 个并发请求会同时触发 `TOKEN_EXPIRED` 踩踏或触发网关 `LIMIT_FLOW`，而 `cardDiscount`（[src/domain.ts](../src/domain.ts#L210-L214)）会静默吞掉异常返回 `null`，导致全场静默退回 ¥250 原价。
   - 按 `f54db10` 重放 `12/11` 的 `B5` 锁失败（`+376ms` 返回），第 2 枪在 `+377ms` 即发出打 `B4`——早于最早的无货查询返回时刻（`+675ms`），证明运行时异步查库存对决胜的第 1、2 枪毫无帮助。
3. **`12/11` 工作日 `07:15` 未见放场不能外推至周末多时段**（原稿第 126 行）：
   `12/10` 已实测证实 `07:15` 存在未付弃单回笼（`A4+A5`），周末 4 个时段 20 组候选的基数远大于工作日单窗口，不应放弃 `07:15` 自动快巡。

### 3.2 三个硬核反例

#### 反例 1：会打乱优先级的反例
- **源码实锤 A（`locked` 移至全场队尾将 B 区首选降到 A 区末尾）**：
  在 [src/snipe.ts](../src/snipe.ts#L188-L190) 中，`case 'locked': cands.push(...cands.splice(i, 1))`。周六第 1 顺位 `B3(14–16)` 若在 `T+200ms` 遇对手并发建单返回 `PIECE_USER_RESERVE_LOCK_FAILED`，即使对手 80ms 后因限购/券校验失败释放了该锁，`B3(14–16)` 已被踢到第 20 位（排在 `A7..A2 12–14` 之后）；当 B 区其余场次售罄而 `A7 12–14` 可订时，系统会跳过已解锁的 `B3(14–16)` 直接订走 A 区。
- **方案实锤 B（原稿第 93 行“30s 备单到点丢弃无卡价组合”误杀第一顺位）**：
  若用户未授权原价回退（或限价 ¥230 < 原价 ¥250），`T−90s` 首批发出的 `#1 B3(14–16)` 询价偶发超时或撞上 `c` 续期失败，而次批 `#6 B3(10–12)` 询价成功，原稿规则会在开售前直接丢弃 `#1 B3(14–16)`，导致首发直接降级打次选时段。

#### 反例 2：可能重复下单或重复付款的反例
- **证据位置**：[src/server.ts](../src/server.ts#L243-L282)、[src/server.ts](../src/server.ts#L341-L416)、[src/scheduler.ts](../src/scheduler.ts#L185-L222)、[src/scheduler.ts](../src/scheduler.ts#L428-L447)、[src/domain.ts](../src/domain.ts#L481-L504)、[src/mtop.ts](../src/mtop.ts#L216-L225)。
- **复现步骤**：
  1. 服务端无进程级全局建单互斥锁，也无同日活动任务冲突拦截。定时任务 A 在 `07:00:05` 狙击未中后清除 `task.creatingAt`（[src/scheduler.ts](../src/scheduler.ts#L446)）进入 2 分钟轮询兜底（注意：定时模式下 `stopIfOwnOrder` 为 `undefined` 关闭状态，见 [src/scheduler.ts](../src/scheduler.ts#L496)）。
  2. 用户同时挂有同一天的另一时段任务 B（或在 `07:00:10` 开启了捡漏任务 B / 点击网页 `POST /api/book`）。
  3. `07:00:15` 场馆放出 `B4(10–12)` 与 `B5(12–14)`：任务 A 命中 `B4(10–12)` 建单并自动调 `payByCard` 扣储值卡 **¥220**；5 秒冷却期后任务 B（即使开启 `stopIfOwnOrder`，[src/domain.ts](../src/domain.ts#L496) 也仅检测重叠窗口与目标场地分页，看不到非重叠窗口 `10–12` 的已成单）命中 `B5(12–14)` 建成第 2 单，并再次调 `payByCard` 自动扣走第二个 **¥220**（双单双扣款 ¥440）。
  4. **叠加限价与布尔转换漏洞**：`runSnipe` 与 `/api/book` 及 `fireChain` 卡失败回退 `c.card = null`（¥250 原价）全程未校验 `maxPrice`；`POST /api/task` 中 `Number("abc")` 产生 `NaN` 会令 `totalPrice > NaN` 恒为 `false`，`Boolean("false")` 会把字符串 `"false"` 当作 `true` 真下单；且 `MtopClient.call` 对 `POST trade.order.create` / `startCardPay` 未禁用 `TOKEN_ERRORS` 下的 `continue` 自动重发。

#### 反例 3：库存筛选反而错失机会的时间线
- **候选顺位**：`#1 B3(14–16) → #2 B7(10–12) → #3 B6(10–12) → #4 A7(12–14)`。
- **毫秒级推演**：
  1. `T−36ms` 发出 `#1 B3(14–16)` → `T+770ms` 返回 `PIECE_INVENTORY_NONE`。
  2. `T+771ms` 发出 `#2 B7(10–12)`；**实验版**同时在同一条 H2 连接并发发出整页 `matrix.price`。
  3. `T+950ms` 散客 X 点击提交 `B6(10–12)` 使其短暂变为 `lock: true`，但 X 在 **`T+1150ms` 因限购/券校验不通过回滚**，`B6(10–12)` 恢复可订；与此同时 `A7(12–14)` 在 `T+1200ms` 被他人抢走。
  4. 实验版整页查询在服务端 `T+1050ms` 读库、`T+1380ms` 返回客户端，拿到瞬态脏快照：**`B6(10–12)` 为 `lock: true`，`A7(12–14)` 为 `inventory: 1`**。
  5. `T+1600ms` `#2 B7(10–12)` 返回 `PIECE_INVENTORY_NONE`，决定第 3 发：
     - **基础版**：按顺位直打 `#3 B6(10–12)`（已于 `T+1150ms` 解锁）→ **一枪命中 B 区好场！**
     - **实验版**：按原稿第 102 行规则因 `lock: true` **跳过已恢复可订的 `B6(10–12)`**，改打已售罄的 `A7(12–14)`，再耗 1000ms 到 `T+2600ms` 失败；期间 `B6(10–12)` 在 `T+2200ms` 被其他散客订走，实验版彻底失败。

### 3.3 首发参数变更的假设区分证据表

| 假设分支 | 零成本验证方法（无需等 07:00 开售） | 可证伪判据与参数动作 |
|---|---|---|
| **H1：业务机时钟与淘宝网关时钟存在固定差** | 热 H2 连接交替采 20 次 `mtop.common.gettimestamp`（`data.t`）与 `mtop.sports.centre.c.common.getServerTime`（`data.result` + `traceId`） | 若 $|\text{offset}_{\text{sports}} - \text{offset}_{\text{taobao}}| \ge 20\text{ms}$，证实 H1，[src/clock.ts](../src/clock.ts) 直接切换为 `getServerTime` 校时 |
| **H2a（网关早到排队过零点）vs H2b（服务端提前放门）** | 解析历史成功单 25 位 `orderId` 前 17 位毫秒时间戳（`yyyyMMddHHmmssSSS`）是否曾 `< 07:00:00.000`，结合首发 `traceId` 与错误码 | 出现 `< 07:00:00.000` 证实 H2b；均 `>= 07:00:00.000` 但 `T−131ms` 进网关报 `LOCK_FAILED` 证实 H2a。只要未见 `<200ms` 的 `NOT_ON_SALE` 早拒，校准业务时钟后首发应前移贴近有效抢锁线，而非停在落后的淘宝时钟 `−40ms` |
| **H3：储值卡核价排在扣库存之前拖慢响应** | 对任意已开售且 `inventory=0` 的场次交替发 5 对“带卡 `discountItems`”与“原价 `[]`”的 `createOrder`（均必报 `INVENTORY_NONE`，0 建单 0 成本） | 若带卡组 `backAt - arrivedAt` 中位数慢 `>= 30ms`，证实核价在扣库存前，07:00 首轮切换原价直抢；若 `< 15ms`，保留储值卡省 ¥30 |

---

## 4. 问题清单总表（区分必须修改与可后置项）

### 4.1 必须修改项（Must-Fix）

| 严重程度 | 证据位置 | 触发场景 | 最小修正 | 验收方法 |
|---|---|---|---|---|
| **Critical** | [src/snipe.ts#L48-L60](../src/snipe.ts#L48-L60)<br>[src/select.ts#L97-L120](../src/select.ts#L97-L120)<br>[src/server.ts#L141-L158](../src/server.ts#L141-L158) | 定时仅单窗口；多窗口按 `window → court` 把 A 区排在 B 区次时段前；20 组单列盲狙前 5 发全卡死在 `14–16` 独苗与 `10–12` 前排 | 1. `courtsNeeded === 1` 时统一按 `(zone[B→A], window, court)` 三级键排序；<br>2. 盲狙限同窗口 ≤ 2 发、总计 3～4 发，未中即转入复用 `prearm` 索引与卡价的分页明牌快抢 | 周六 20 组、周日 19 组离线排序回放一致；模拟前 3 发无货后第 4 步直接发 B 区单页查询并 0ms 复用卡价建单 |
| **Critical** | [src/scheduler.ts#L410-L438](../src/scheduler.ts#L410-L438)<br>[src/snipe.ts#L194-L197](../src/snipe.ts#L194-L197)<br>[src/server.ts#L243-L260](../src/server.ts#L243-L260)<br>[src/server.ts#L349-L410](../src/server.ts#L349-L410) | 1. `runSnipe`、`/api/book` 及卡失败回退原价均无视 `maxPrice`；<br>2. `NaN` 穿透限价、`Boolean("false")` 误判真下单；<br>3. 同进程双任务/双入口并发命中双建单双扣卡 | 1. 严格校验 `confirm === true` 与正整数分 `maxPrice`，全路径（含去卡回退后）强制校验应付 `<= maxPrice`；<br>2. 增加进程级写单互斥锁 `orderMutex` 与同日活动/未知任务冲突拦截；<br>3. 支持任务级独立控制是否自动调 `startCardPay` | 单测：限价 50 / 原价 80 / 卡价 64 在全部入口及去卡回退路径均为 0 建单 0 支付；`"false"` 与 `NaN` 拒绝；双任务并发命中仅发 1 次底层 `createOrder` |
| **Critical** | [src/clock.ts#L40-L50](../src/clock.ts#L40-L50)<br>[src/snipe.ts#L91-L123](../src/snipe.ts#L91-L123)<br>[src/mtop.ts#L157](../src/mtop.ts#L157)<br>[src/orderPayload.ts#L51](../src/orderPayload.ts#L51) | 未校准订场业务时钟；`PRE_OPEN_GRACE_MS = 100` 令 `T−36ms～T+99ms` 锁错误原地死磕；请求 `t` 与 `timestamp` 用本机 `Date.now()` | 1. 接入 `sports.centre.c.common.getServerTime` 校时并将 `serverClock.now()` 注入 `mtop.ts` 与 `orderPayload.ts`；<br>2. 仅明确未开售码原地 `retry`，已开售窗口锁冲突一律换场且同区仅延后 2 位（不跨入 A 区后） | 虚拟时钟测试：本机慢 10s 时签名 `t` 与 `timestamp` 仍对齐服务器；`T−20ms` 遇 `PIECE_LOCKED` 立即换下一块 B 场且不掉到 A 区后 |
| **High** | [docs/snipe-optimization-2026-12-13-review.md#L98-L105](./snipe-optimization-2026-12-13-review.md#L98-L105)<br>[src/transport.ts#L70-L88](../src/transport.ts#L70-L88)<br>[src/scheduler.ts#L393](../src/scheduler.ts#L393) | 实验版在建单在途时同连接并发拉 114KB 整页阻塞 H2；未开 `TCP_NODELAY`；冲刺期每秒 PING 触发 Nagle 憋包 | 1. 砍掉实验版在途整页查询；<br>2. `H2Pool.connect` 开启 `s.socket?.setNoDelay(true)`；<br>3. `keepWarm` 停在 `T − 500ms`，并在 `T − 200ms` 预构建首包 payload | 模拟测试断言 `T−500ms ～ T+5s` 零 PING 帧，建单在途期间零并发 `matrix.price` 请求 |
| **High** | [src/snipe.ts#L66-L78](../src/snipe.ts#L66-L78)<br>[src/mtop.ts#L216-L225](../src/mtop.ts#L216-L225) | `prearm` 20 并发 `optimumDiscount` 遇 `c` 续期踩踏或流控；`mtop.ts` 对写接口未禁续期自动重发 | 1. `prearm` 先单次读整页刷鲜 `c`，再以 `concurrency = 3` 分批查卡价；<br>2. `createOrder` 与 `startCardPay` 显式设 `allowTokenRetry: false` | 模拟 `c` 过期 + 20 组备单：仅刷新 1 次 `c`，20 组顺位不变；`createOrder` 遇 `TOKEN_EXPIRED` 绝不重发第 2 次底层请求 |

### 4.2 强烈建议项与可后置项（Postponable）

| 优先级 | 严重程度 | 证据位置 | 触发场景 | 最小修正 | 验收方法 |
|---|---|---|---|---|---|
| **强烈建议本轮纳入** | **High** | [src/domain.ts#L340-L349](../src/domain.ts#L340-L349)<br>[src/scheduler.ts#L203](../src/scheduler.ts#L203) | 定时任务 `07:02` 结束，T−6 天人工挂 `watch` 落入 `60s` 慢轮询，必丢 `07:15` 未支付单 15 分钟回笼潮 | 首轮明确未成交（0 次 `unknown`）时，支持同任务自动守候 `07:14:45–07:16:30`（1.5s 分页快巡 + 预装卡价直打），或豁免开售早间 `07:00–07:20` 的 60s 慢轮询 | 虚拟时钟推进至 `07:15:02` 释放空场，断言 2s 内命中并 0 前置校验直发建单 1 次后停止 |
| **可后置** | **Medium** | [src/snipe.ts#L214-L223](../src/snipe.ts#L214-L223)<br>[public/tasks.js#L83-L90](../public/tasks.js#L83-L90)<br>[public/tasks.js#L249](../public/tasks.js#L249) | 多时段同场号（如 4 个时段都有 `B3`）弹道只印 `B3`，`bookedOf` 硬取 `windows[0]` 显示错时段；前端残留“挑前 4 个”文案 | `Shot` 与 `Task` 持久化实际 `window` 与 `court`，弹道打印 `B3@14-16`，前端统一读取持久化结果字段 | 首窗口落空、第 2 窗口命中时，网页卡片、通知、`orders.jsonl` 三处一致 |
| **可后置** | **Medium** | [src/scheduler.ts#L663-L671](../src/scheduler.ts#L663-L671)<br>[src/domain.ts#L120](../src/domain.ts#L120)<br>[src/domain.ts#L482-L504](../src/domain.ts#L482-L504) | `tasks.json` 损坏被当空覆盖丢未知单告警；首轮整页缺场后 `index` 不自愈；分页 `stopIfOwnOrder` 漏看非目标场本单 | 损坏文件备份 `.corrupt` 并熔断自动发单；`stopIfOwnOrder` 支持首轮/定期全页核对同日本单 | 构造损坏 `tasks.json` 启动服务，验证原文件未丢失且建单数为 0 |

---

## 5. 独立推荐方案（最小可交付范围与待确认取舍）

### 5.1 推荐的最小可交付方案：「双实验定参 + 三段式漏斗抢场 + 硬互斥护栏」

1. **赛前 30 秒离线定参（零成本）**：
   - 跑一次只读 `getServerTime` vs `gettimestamp` 对齐时钟源；
   - 跑一次已售罄场 `createOrder`（带卡 vs 原价）测清储值卡核价是否在抢锁前。
2. **开售前净空备战（`T − 90s ～ T − 0.5s`）**：
   - `T − 90s` 拉一次整页矩阵：建立场地分页索引、刷鲜 `c` 令牌、按 `(zone[B→A], window, court)` 排出全序候选，并以 `concurrency = 3` 分批算好卡价缓存入内存字典；
   - `T − 60s` / `T − 15s` 用业务时钟校时，连接开启 `TCP_NODELAY`，`T − 500ms` 停止 `keepWarm` PING，`T − 200ms` 预构建首包 payload 并持久化 `creatingAt`。
3. **三段式漏斗执行（单任务闭环，任一阶段 `ordered` 或 `unknown` 立即停机）**：
   - **第一段（`07:00.000 ～ ~07:02.0s` 跨窗短盲狙）**：贴业务开售线打 3～4 发（同窗口限 2 发），抢第 1 秒极限先手；
   - **第二段（`~07:02.0s ～ 07:01:00` 预建索引单页明牌快抢）**：若短盲狙全报无货，立即退出盲猜，复用 `prearm` 索引查轻量分页（优先 B2–B7 单页 ~250ms），按三级偏好全序挑实时 `inventory === 1 && !lock` 的最高优场，复用 `prearm` 卡价 **0ms 直发 `createOrder`**；
   - **第三段（`07:14:45 ～ 07:16:30` 回笼快巡 + 分窗口截止捡漏）**：若前两段均为明确业务无货（0 次 `unknown`），自动在 `07:15` 前后按 `1.5s` 间隔快巡捕捉 15 分钟未付释放单，之后转入各窗口按自身退款线独立裁剪的常规捡漏。

### 5.2 仍需用户确认的 4 项取舍

1. **周六盲狙首枪目标**：周六 `14–16` 全馆仅 `B3` 一根独苗（集火最惨烈，陪跑代价 ~800ms），是坚持 **`#1` 仍打 `B3(14–16)` 博头彩、同窗限 2 发快速切 `10–12`**，还是允许周六首枪直接打存活面宽 6 倍的 **`10–12` B 区错位场（如 `B4/B6`）**、将 `B3(14–16)` 交给 `07:15` 回笼与捡漏？
2. **速度 vs ¥30 卡折扣**：若售罄场实测带储值卡建单比原价慢 `≥ 30ms`，周末 07:00 首轮是否授权切换**原价 ¥250 建单**（原价未付单后续在小程序无法补刷储值卡折扣，实付多 ¥30）？
3. **建单与扣卡是否解耦**：是否将“带储值卡折扣建 `UNPAID` 单（锁场 15 分钟）”与“建单后自动调 `startCardPay` 扣余额”拆开，实战采用**带卡价锁单 + 15 分钟内人工在小程序点确认支付**（既锁住 ¥220 优惠价，又可随时零成本 `closeOrder`、彻底杜绝误扣款）？
4. **`07:15` 回笼衔接模式**：在首轮 **100% 明确业务拒单（0 次超时/未知）** 前提下，是采用**同任务自动衔接 `07:14:45–07:16:30` 快巡与后续捡漏**，还是维持原稿的 **`07:02` 停机等待人工手动挂捡漏**？
