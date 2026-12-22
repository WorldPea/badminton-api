# 查看助手的执行过程

执行追踪记录每次工具循环走了几轮、选了哪个工具、各步耗时和成败，以及模型服务返回的 token 用量。它由[通用核心](../src/core/trace.ts)提供，订场、笔记和 MCP 助手都适用，默认关闭。

## 在本机开启

启动服务时设置 `AGENT_TRACE=1`，其他取值都视为关闭：

```bash
AGENT_TRACE=1 npm run serve
```

事件按 UTC 日期追加到 `data/agent-traces/YYYY-MM-DD.jsonl`，每行一个 JSON 对象，新文件仅本人可读写。该目录随 `data/` 被 Git 忽略。程序不会自动清理，不需要时直接删除文件。

`bash scripts/pack.sh --full` 会打包整个 `data/`，其中包括追踪文件。`npm test` 和 `node --test` 运行时不写本机追踪文件，设置了 `AGENT_TRACE=1` 也一样，模拟请求不会混入记录。直接用 `node src/xxx.test.ts` 运行单个测试时没有这层保护，请使用 `node --test`。

## 事件内容

一次请求中，每轮记录 `model`，实际执行工具时再记录 `tool`，结束时记录一条 `request`。普通问答直接返回正文时只有 `model` 和 `request`，两条都不含正文和工具名。同一请求的 `requestId` 相同，它是随机生成的，与模型的调用 ID 无关。

```json
{"requestId":"6f0c…","at":"2026-12-22T02:30:01.200Z","ms":812,"type":"model","round":1,"outcome":"ok","tool":"searchNotes","usage":{"inputTokens":310,"outputTokens":18}}
{"requestId":"6f0c…","at":"2026-12-22T02:30:01.206Z","ms":6,"type":"tool","round":1,"outcome":"ok","tool":"searchNotes"}
{"requestId":"6f0c…","at":"2026-12-22T02:30:01.206Z","ms":819,"type":"request","rounds":1,"outcome":"ok"}
```

| 字段 | 含义 |
|---|---|
| `at`、`ms` | 该步结束的 UTC 时间和耗时（毫秒） |
| `round`、`rounds` | 当前轮次（从 1 开始）、请求已进入的轮数 |
| `tool` | 通过本轮白名单校验的工具名。模型回复不合格时没有此字段 |
| `usage` | 模型服务返回的输入、输出 token 数。未返回或格式不对时省略 |
| `outcome` | 结果分类，见下表 |

| `outcome` | 含义 |
|---|---|
| `ok` | 该步正常结束 |
| `invalid_input` | 对话格式有误或含敏感信息，没有请求模型 |
| `unavailable` | 连接失败、HTTP 状态异常或响应无法解析 |
| `bad_reply` | 模型回复不符合协议，如未知工具、多余字段、重复调用 ID |
| `timeout` | 该步失败时，请求的 30 秒期限已过 |
| `tool_error` | 工具抛出错误，或返回值无法处理 |
| `limit` | 三轮后仍未得到最终结果 |
| `error` | 生成本轮工具清单时出错 |

`ok` 只表示程序正常返回，不代表模型理解正确，也不代表已经订场。例如参数不合适时，助手追问用户也记为 `ok`。

进入 `runAgent()` 之前就结束的请求没有追踪记录。例如订场拦截敏感消息、会话直接修改间隔、MCP 握手或工具发现失败。订场按已查库存返回试算时，追踪仍会记录导致降级的模型故障。

## 不会记录的内容

事件不包含消息、提示词、模型原文、模型名称、工具参数和结果、密钥、身份、笔记、订单、文件路径或异常原文。失败分类由程序执行到哪一步决定，不读取错误信息。

## 读取和汇总

查看某次请求，把 ID 换成实际值：

```bash
grep -h '"requestId":"6f0c' data/agent-traces/*.jsonl
```

按工具和结果汇总某一天的次数、平均耗时和 token：

```bash
node -e '
const rows = {};
for (const line of require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n")) {
  const e = JSON.parse(line);
  const r = rows[[e.type, e.tool ?? "-", e.outcome].join(" ")] ??= { count: 0, ms: 0, input: 0, output: 0 };
  r.count++; r.ms += e.ms; r.input += e.usage?.inputTokens ?? 0; r.output += e.usage?.outputTokens ?? 0;
}
for (const r of Object.values(rows)) r.ms = Math.round(r.ms / r.count);
console.table(rows);
' data/agent-traces/2026-12-22.jsonl
```

服务未返回用量的调用按 0 计入，汇总值可能低于实际消耗。

## 在代码中接收事件

调用核心时传入 `trace`，它会取代本机文件：

```ts
import { runAgent, type TraceEvent } from './core/index.ts';

const events: TraceEvent[] = [];
await runAgent(settings, messages, session, { trace: event => { events.push(event); } });
```

核心同步调用接收器，不等待它返回的 Promise，并忽略抛错和拒绝。接收器应尽快返回，长时间的同步计算仍会占用 Node 的事件循环。

本机文件在后台逐条写入。写入失败时丢弃该事件，助手照常回复，也没有提示。进程被强制结束时，尚未写完的事件会丢失。

新增事件字段时，只使用固定分类、计数或白名单内的名称，并在[追踪测试](../src/trace.test.ts)中补充脱敏检查。
