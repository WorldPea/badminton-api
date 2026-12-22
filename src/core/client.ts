import fs from 'node:fs';
import { selectProfile } from './models.ts';
import type { AgentMessage, AgentSettings, FunctionTool, JsonObject, ToolCall, TraceUsage } from './types.ts';

const file = new URL('../../agent.local.json', import.meta.url);
const unavailable = '助手暂时不可用，请稍后再试。';
export const defaultBadReply = '未能识别助手的回复，请重试。';
export const maxContentLength = 800;

/** 识别手机号、长号码和常见密钥。用户消息与模型答复共用。 */
export function hasSensitive(content: string) {
  return /1[3-9]\d{9}|\d{15,}/.test(content.replace(/[\s-]/g, '')) ||
    /sk-[\w-]{8,}|api[ _-]?key|cookie|bearer|token\s*[=:]|SCT[\da-z]{10,}/i.test(content);
}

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

type Errors = { badReply: string; unavailable?: string };
type OnResponse = (usage?: TraceUsage) => void;

/** 发出一次模型请求，返回未经校验的首个候选。 */
async function requestChoice<Name extends string>(
  settings: AgentSettings, messages: AgentMessage<Name>[], tools: FunctionTool<Name>[], toolChoice: 'required' | 'auto',
  signal: AbortSignal, send: typeof fetch, errors: Errors, onResponse?: OnResponse,
): Promise<any> {
  const { url, model, apiKey } = settings;
  // DeepSeek 的思考模式不支持强制选工具。其他兼容服务不传专有参数。
  const extra = url.hostname === 'api.deepseek.com' ? { thinking: { type: 'disabled' } } : {};
  let choice;
  let usage;
  try {
    const res = await send(url, {
      method: 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}) },
      body: JSON.stringify({ model, messages, tools, tool_choice: toolChoice, stream: false, ...extra }),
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
  return choice;
}

/** 无参数调用的结构正确，但工具未开放。业务可以识别误选，不能据此执行调用。 */
export class UnlistedToolError extends Error {
  readonly #tool: string;

  constructor(message: string, tool: string) {
    super(message);
    this.#tool = tool;
  }

  matches(registry: object) {
    return Object.hasOwn(registry, this.#tool);
  }
}

/** 只接受一个本轮开放的工具。这里检查字段名，参数值交给各业务分支校验。 */
function readCall<Name extends string>(choice: any, tools: FunctionTool<Name>[], badReply: string): ToolCall<Name> {
  const calls = choice?.message?.tool_calls;
  if ((choice?.finish_reason && choice.finish_reason !== 'tool_calls') ||
      !Array.isArray(calls) || calls.length !== 1) throw new Error(badReply);
  const call = calls[0];
  const fn = call?.function;
  if (call?.type !== 'function' || typeof call.id !== 'string' || !call.id.trim() ||
      typeof fn?.arguments !== 'string' || fn.arguments.length > 4096) throw new Error(badReply);
  let args: JsonObject;
  try {
    args = JSON.parse(fn.arguments);
  } catch {
    throw new Error(badReply);
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error(badReply);
  const keys = Object.keys(args);
  const tool = tools.find(t => t.function.name === fn.name);
  if (!tool) {
    if (typeof fn.name === 'string' && !keys.length) throw new UnlistedToolError(badReply, fn.name);
    throw new Error(badReply);
  }
  const allowed = tool.function.parameters.properties;
  if (keys.some(k => !Object.hasOwn(allowed, k))) throw new Error(badReply);
  return {
    id: call.id, name: tool.function.name, args,
    message: {
      role: 'assistant', content: null,
      tool_calls: [{ id: call.id, type: 'function', function: { name: tool.function.name, arguments: fn.arguments } }],
    },
  };
}

// 有些服务会把工具调用或思考过程写进正文。这类内容不是给用户看的答复，也不能当成调用执行。
const leakedMarkup = /<\/?(?:think|tool_call|function)|<[|｜]|\[TOOL_CALLS\]|"(?:arguments|parameters)"\s*:/i;

/**
 * 只接受正常结束的纯文本。长度和敏感信息按对话历史的标准检查，通过的答复下一轮可以原样带回。
 * 兼容服务的密钥不一定有 sk- 前缀，因此另外比对当前配置的原值。
 */
function readText({ finish_reason, message }: any, apiKey: string, badReply: string): string {
  const { role = 'assistant', content, refusal, function_call } = message;
  const text = typeof content === 'string' ? content.trim() : '';
  if ((finish_reason && finish_reason !== 'stop') || role !== 'assistant' || refusal || function_call ||
      !text || text.length > maxContentLength || hasSensitive(text) || leakedMarkup.test(text) ||
      (apiKey && text.includes(apiKey))) throw new Error(badReply);
  return text;
}

/** 强制选工具，不采信模型正文。 */
export async function chooseTool<Name extends string>(
  settings: AgentSettings, messages: AgentMessage<Name>[], tools: FunctionTool<Name>[],
  signal: AbortSignal, send: typeof fetch, errors: Errors, onResponse?: OnResponse,
): Promise<ToolCall<Name>> {
  const choice = await requestChoice(settings, messages, tools, 'required', signal, send, errors, onResponse);
  return readCall(choice, tools, errors.badReply);
}

/** 由模型决定选工具还是直接答复。只要带了工具调用就按调用校验，不合格时报错，不改用正文。 */
export async function chooseToolOrText<Name extends string>(
  settings: AgentSettings, messages: AgentMessage<Name>[], tools: FunctionTool<Name>[],
  signal: AbortSignal, send: typeof fetch, errors: Errors, onResponse?: OnResponse,
): Promise<ToolCall<Name> | { text: string }> {
  const choice = await requestChoice(settings, messages, tools, 'auto', signal, send, errors, onResponse);
  const calls = choice?.message?.tool_calls;
  // 没有调用时，兼容服务可能省略该字段，也可能返回 null 或空数组。
  const noCalls = calls == null || (Array.isArray(calls) && !calls.length);
  if (choice?.message && noCalls) return { text: readText(choice, settings.apiKey, errors.badReply) };
  return readCall(choice, tools, errors.badReply);
}
