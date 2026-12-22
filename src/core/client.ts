import fs from 'node:fs';
import { selectProfile } from './models.ts';
import type { AgentMessage, AgentSettings, FunctionTool, JsonObject, ToolCall, TraceUsage } from './types.ts';

const file = new URL('../../agent.local.json', import.meta.url);
const unavailable = '助手暂时不可用，请稍后再试。';
export const defaultBadReply = '未能识别助手的回复，请重试。';

export function agentSettings(raw: JsonObject): AgentSettings {
  const { baseUrl, model, apiKey = '' } = raw;
  if (typeof baseUrl !== 'string' || !URL.canParse(baseUrl) || typeof model !== 'string' ||
      !model.trim() || typeof apiKey !== 'string' || /[\r\n]/.test(apiKey.trim())) throw new Error(unavailable);
  const url = new URL(baseUrl);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) throw new Error(unavailable);
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/chat/completions') ? path : path + '/chat/completions';
  if (!local && !apiKey.trim()) throw new Error(unavailable);
  return { url, model: model.trim(), apiKey: apiKey.trim() };
}

/** moduleId 只能由服务端代码写定，不能取自请求内容。省略时使用默认配置。 */
export function loadAgentSettings(moduleId?: string) {
  try {
    return agentSettings(selectProfile(JSON.parse(fs.readFileSync(file, 'utf8')), moduleId) as JsonObject);
  } catch {
    throw new Error(unavailable);
  }
}

/** 只取兼容协议中的两个计数，其余用量字段不进入追踪。 */
function tokenUsage(raw: any): TraceUsage | undefined {
  const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0 ? Number(n) : undefined;
  const inputTokens = count(raw?.prompt_tokens);
  const outputTokens = count(raw?.completion_tokens);
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return { inputTokens, outputTokens };
}

/** 只接受一个本轮开放的工具。这里检查字段名，参数值交给各业务分支校验。 */
export async function chooseTool<Name extends string>(
  settings: AgentSettings, messages: AgentMessage<Name>[], tools: FunctionTool<Name>[],
  signal: AbortSignal, send: typeof fetch, errors: { badReply: string; unavailable?: string },
  onResponse?: (usage?: TraceUsage) => void,
): Promise<ToolCall<Name>> {
  const { url, model, apiKey } = settings;
  const { badReply } = errors;
  // DeepSeek 的思考模式不支持强制选工具。其他兼容服务不传专有参数。
  const extra = url.hostname === 'api.deepseek.com' ? { thinking: { type: 'disabled' } } : {};
  let choice;
  let usage;
  try {
    const res = await send(url, {
      method: 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}) },
      body: JSON.stringify({ model, messages, tools, tool_choice: 'required', stream: false, ...extra }),
    });
    if (!res.ok) throw new Error();
    const body = await res.json();
    choice = body.choices?.[0];
    usage = tokenUsage(body.usage);
  } catch {
    throw new Error(errors.unavailable ?? unavailable);
  }
  // 先于协议校验上报，格式不合格的回复也已消耗 token。
  onResponse?.(usage);
  const calls = choice?.message?.tool_calls;
  if ((choice?.finish_reason && choice.finish_reason !== 'tool_calls') ||
      !Array.isArray(calls) || calls.length !== 1) throw new Error(badReply);
  const call = calls[0];
  const fn = call?.function;
  if (call?.type !== 'function' || typeof call.id !== 'string' || !call.id.trim() ||
      typeof fn?.arguments !== 'string' || fn.arguments.length > 4096) throw new Error(badReply);
  const tool = tools.find(t => t.function.name === fn.name);
  if (!tool) throw new Error(badReply);
  let args: JsonObject;
  try {
    args = JSON.parse(fn.arguments);
  } catch {
    throw new Error(badReply);
  }
  const allowed = tool.function.parameters.properties;
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(k => !Object.hasOwn(allowed, k))) throw new Error(badReply);
  return {
    id: call.id, name: tool.function.name, args,
    message: {
      role: 'assistant', content: null,
      tool_calls: [{ id: call.id, type: 'function', function: { name: tool.function.name, arguments: fn.arguments } }],
    },
  };
}
