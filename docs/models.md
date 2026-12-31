# 为不同业务指定模型

所有业务可以共用一个模型，也可以各用各的。例如订场使用远程服务，笔记只发往本机模型。模型由服务端的 `agent.local.json` 决定，网页、请求体和 URL 参数都不能查看或更改。

该文件放在项目根目录，已加入 Git 忽略列表。保存后，下一次对话请求生效，不用重启服务。

## 所有业务共用一个模型

原有写法继续有效，不需要迁移：

```json
{
  "baseUrl": "https://api.deepseek.com",
  "model": "deepseek-flash",
  "apiKey": "替换为服务端密钥"
}
```

## 按业务分别指定

在 `profiles` 中为每个模型起名，再用 `moduleProfiles` 指定哪个业务用哪一份：

```json
{
  "defaultProfile": "main",
  "profiles": {
    "main": {
      "baseUrl": "https://api.deepseek.com",
      "model": "deepseek-flash",
      "apiKey": "替换为服务端密钥"
    },
    "local": {
      "baseUrl": "http://127.0.0.1:11434/v1",
      "model": "替换为本机模型名称"
    }
  },
  "moduleProfiles": {
    "knowledge": "local"
  }
}
```

这个例子中，笔记助手使用 `local`，订场助手没有单独指定，使用 `main`。

| 字段 | 含义 |
|---|---|
| `profiles` | 必填。键是自定义的配置名，值的写法与单模型相同 |
| `defaultProfile` | 未在 `moduleProfiles` 中列出的业务使用哪份配置 |
| `moduleProfiles` | 可省略。键是业务的模块标识，值是配置名。订场为 `badminton`，笔记为 `knowledge`，[MCP 助手](mcp.md)为 `mcp` |

每份配置都须兼容 OpenAI Chat Completions 的强制工具调用。订场助手的[普通问答](hybrid.md)还会使用 `tool_choice: "auto"`。远程地址须用 HTTPS 并填写密钥，本机地址可用 HTTP 并省略密钥。当接入第三方兼容网关上的推理模型且强制选工具不支持思考模式时，可在该模型对象中加 `"thinking": "disabled"` 显式关闭思考模式（也可设 `"enabled"` 保留思考模式）。详见 [README 的订场助手一节](../README.md#订场助手)。

## 配置有误时

助手会拒绝请求并提示“暂时不可用”，不会改用其他地址。提示中不说明具体原因，以免向客户透露配置。

- 业务指定的配置不存在或内容无效时，只有该业务不可用，不会退回 `defaultProfile`。
- 各份配置互不补全。远程配置缺少密钥时直接拒绝，不会使用另一份配置的密钥。
- 出现 `profiles`、`defaultProfile` 或 `moduleProfiles` 任一字段，就按多模型结构读取。此时最外层只能有这三个字段，与 `baseUrl`、`model`、`apiKey` 混用或写错字段名都会使所有业务不可用。
- 模型服务连接失败或返回错误时，本次请求直接失败，不会换另一个模型重试。

- `moduleProfiles` 中有未注册的模块标识时，所有业务的助手都不可用。例如把 `knowledge` 误写成 `knowlege`，服务会在请求模型前拒绝，不会把笔记提问发往默认地址。已注册但未启用的模块可以保留配置。

模型配置只在对话时读取。配置有误不影响服务启动、已有的预约任务和主页面订场，改正后下一次对话即可恢复。

在项目根目录运行以下命令，核对各业务实际使用的主机。它只读取本机配置，不连接模型，也不显示密钥。`ids` 须与[模块注册表](../src/modules.ts)一致，新增业务后请补上：

```bash
node --input-type=module -e '
import { loadAgentSettings } from "./src/core/index.ts";
import { setKnownModuleIds } from "./src/core/models.ts";
const ids = ["badminton", "knowledge", "mcp"];
setKnownModuleIds(ids);
for (const id of ids) {
  try { console.log(id, loadAgentSettings(id).url.host); }
  catch { console.log(id, "配置无效"); }
}'
```

## 在新业务中使用

在服务端代码里传入固定的模块标识，与[模块注册表](../src/modules.ts)中的 `id` 保持一致：

```ts
return runAgent(loadAgentSettings('mcp'), messages, session());
```

`moduleProfiles` 中有这个标识就用指定的配置，没有则用默认配置。不传标识时也用默认配置。

服务启动时，`loadModules()` 调用 `setKnownModuleIds()`，把注册表中的全部标识交给核心，用来检查 `moduleProfiles`。新业务加入注册表即可，不需要修改核心。脱离服务单独使用核心且未调用该函数时，不限定标识，拼写错误也不会被发现。

标识必须写在代码里，不要取自请求内容。HTTP 入口只接受已启用的模块，其他 `module` 参数返回 404。`loadAgentSettings()` 的返回值含有密钥，不要写入日志、追踪或回复。

相关测试在 [models.test.ts](../src/models.test.ts)，使用临时目录和模拟响应，不读取本机配置。
