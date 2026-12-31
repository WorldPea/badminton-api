import fs from 'node:fs';
import { selectProfile } from './models.ts';
import type { AgentMessage, AgentSettings, FunctionTool, JsonObject, ThinkingMode, ToolCall, TraceReason, TraceUsage } from './types.ts';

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
  const { baseUrl, model, apiKey = '', thinking } = raw;
  if (typeof baseUrl !== 'string' || !URL.canParse(baseUrl) || typeof model !== 'string' ||
      !model.trim() || typeof apiKey !== 'string' || /[\r\n]/.test(apiKey.trim())) throw new Error(unavailable);
  if (thinking !== undefined && thinking !== 'disabled' && thinking !== 'enabled') throw new Error(unavailable);
  const url = new URL(baseUrl);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) throw new Error(unavailable);
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/chat/completions') ? path : path + '/chat/completions';
  if (!local && !apiKey.trim()) throw new Error(unavailable);
  const resolved: AgentSettings = { url, model: model.trim(), apiKey: apiKey.trim() };
  if (thinking !== undefined) resolved.thinking = thinking as ThinkingMode;
  return resolved;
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

type ReplyPolicy = { badReply: string; unavailable?: string; strictToolReply?: boolean };
export type ModelDiagnostics = { usage?: TraceUsage; status?: number; reason?: TraceReason };
type OnResponse = (diag: ModelDiagnostics) => void;

/** 流式响应的总长度上限。正文最多 800 字，其余主要是每段的外层字段和不使用的思考内容。 */
const maxStreamLength = 4_000_000;

/** 按 SSE 格式逐条取出 data。多字节字符和 CRLF 可能被拆在两段里，注释行和其他字段忽略。 */
async function* eventData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let rest = '';
  let total = 0;
  let data: string[] = [];
  const read = function* (text: string, last: boolean) {
    total += text.length;
    if (total > maxStreamLength) throw new Error();
    rest += text;
    // 末尾的 CR 可能是 CRLF 的前半，等下一段再判断。
    const lines = rest.split(last ? /\r\n|\r|\n/ : /\r\n|\r(?!$)|\n/);
    rest = last ? '' : lines.pop()!;
    // 有些服务最后一条后面没有空行。
    for (const line of last ? [...lines, ''] : lines) {
      if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
      else if (!line && data.length) {
        yield data.join('\n');
        data = [];
      }
    }
  };
  for await (const chunk of body) yield* read(decoder.decode(chunk, { stream: true }), false);
  yield* read(decoder.decode(), true);
}

/** 把流式响应拼成与普通响应相同的候选，之后走同一套校验。没有正常结束时抛错，不使用已收到的部分。 */
export async function readStream(body: ReadableStream<Uint8Array>, onText: (text: string) => void) {
  let text: string | undefined = '';
  const calls = new Map<unknown, { id?: string; type: unknown; function: { name: string; arguments: unknown } }>();
  const message: Record<string, unknown> = {};
  let finish_reason: unknown;
  let usage: unknown;
  let done = false;
  for await (const data of eventData(body)) {
    if (data.trim() === '[DONE]') {
      done = true;
      break;
    }
    const chunk = JSON.parse(data);
    if (!chunk || typeof chunk !== 'object' || chunk.error) throw new Error();
    usage = chunk.usage ?? usage;
    // 只有一个候选。用量可能单独一条，此时 choices 为空。
    const choice = chunk.choices?.find((c: any) => !c?.index);
    if (!choice) continue;
    finish_reason = choice.finish_reason || finish_reason;
    const { content, tool_calls, ...others } = choice.delta ?? {};
    for (const key of ['role', 'refusal', 'function_call']) if (others[key]) message[key] = others[key];
    if (content != null) text = typeof content === 'string' && text !== undefined ? text + content : undefined;
    for (const { index, id, type, function: fn } of tool_calls ?? []) {
      // 有些服务每段都重复 ID 和名称。ID 不同就是另一个调用，即使序号相同也不能拼在一起。
      let key = index ?? (id || [...calls.keys()].at(-1));
      const seen = calls.get(key)?.id;
      if (id && seen && seen !== id) key = id;
      if (!calls.has(key)) calls.set(key, { type: 'function', function: { name: '', arguments: '' } });
      const call = calls.get(key)!;
      if (id) call.id = id;
      if (type) call.type = type;
      if (fn?.name && fn.name !== call.function.name) call.function.name += fn.name;
      if (fn?.arguments != null) call.function.arguments = typeof fn.arguments === 'string' ? call.function.arguments + fn.arguments : fn.arguments;
    }
    if (content && text && text.length <= maxContentLength && !calls.size && !message.refusal && !message.function_call &&
        (!message.role || message.role === 'assistant')) onText(text);
  }
  if (!done && !finish_reason) throw new Error();
  // 任意片段格式不对都不采信已收到的半截文字。
  message.content = text;
  if (calls.size) message.tool_calls = [...calls.values()];
  return { choice: { finish_reason, message }, usage };
}

/** 发出一次模型请求，返回未经校验的首个候选。提供 onText 时用流式请求。 */
async function requestChoice<Name extends string>(
  settings: AgentSettings, messages: AgentMessage<Name>[], tools: FunctionTool<Name>[], toolChoice: 'required' | 'auto',
  signal: AbortSignal, send: typeof fetch, errors: ReplyPolicy, onResponse?: OnResponse, onText?: (text: string) => void,
): Promise<any> {
  const { url, model, apiKey, thinking } = settings;
  // DeepSeek 等推理模型的思考模式常不支持强制选工具。支持显式配置 thinking: "disabled" 适配任意兼容网关。
  const disableThinking = thinking ? thinking === 'disabled' : url.hostname === 'api.deepseek.com';
  const extra = disableThinking ? { thinking: { type: 'disabled' } } : {};
  let choice;
  let usage;
  let diagStatus: number | undefined;
  let diagReason: TraceReason = 'network';
  try {
    const res = await send(url, {
      method: 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}) },
      body: JSON.stringify({ model, messages, tools, tool_choice: toolChoice, stream: Boolean(onText), ...extra }),
    });
    if (!res.ok) {
      if (Number.isInteger(res.status) && res.status >= 100 && res.status <= 599) diagStatus = res.status;
      diagReason = 'http_status';
      throw new Error();
    }
    diagReason = 'invalid_body';
    // 有些服务会忽略 stream，直接返回完整的 JSON。
    if (onText && res.body && /^text\/event-stream\b/i.test(res.headers.get('content-type') ?? '')) {
      const streamed = await readStream(res.body, onText);
      choice = streamed.choice;
      usage = tokenUsage(streamed.usage);
    } else {
      const body = await res.json();
      choice = errors.strictToolReply && (body.error || !Array.isArray(body.choices) || body.choices.length !== 1)
        ? undefined : body.choices?.[0];
      usage = tokenUsage(body.usage);
    }
  } catch {
    onResponse?.({ status: diagStatus, reason: diagReason });
    throw new Error(errors.unavailable ?? unavailable);
  }
  // 先于协议校验上报，格式不合格的回复也已消耗 token。
  onResponse?.({ usage });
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
function readCall<Name extends string>(
  choice: any, tools: FunctionTool<Name>[], { badReply, strictToolReply }: ReplyPolicy, onBad?: (reason: TraceReason) => void,
): ToolCall<Name> {
  const reject = (reason: TraceReason, err?: Error): never => {
    onBad?.(reason);
    throw err ?? new Error(badReply);
  };
  if (!choice) return reject('empty_choice');
  if (strictToolReply) {
    const { role = 'assistant', content, refusal, function_call } = choice?.message ?? {};
    if (role !== 'assistant' || refusal != null || function_call != null || (content != null && content !== ''))
      return reject('mixed_content');
  }
  const calls = choice?.message?.tool_calls;
  if (choice?.finish_reason && choice.finish_reason !== 'tool_calls') return reject('invalid_call');
  if (!Array.isArray(calls) || calls.length === 0) return reject('empty_choice');
  if (calls.length !== 1) return reject('multi_tool');
  const call = calls[0];
  const fn = call?.function;
  if (call?.type !== 'function' || typeof call.id !== 'string' || !call.id.trim() ||
      typeof fn?.arguments !== 'string' || fn.arguments.length > 4096) return reject('invalid_call');
  let args: JsonObject;
  try {
    args = JSON.parse(fn.arguments);
  } catch {
    return reject('invalid_call');
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return reject('invalid_call');
  const keys = Object.keys(args);
  const tool = tools.find(t => t.function.name === fn.name);
  if (!tool) {
    if (typeof fn.name === 'string' && !keys.length) return reject('unlisted_tool', new UnlistedToolError(badReply, fn.name));
    return reject('unlisted_tool');
  }
  const allowed = tool.function.parameters.properties;
  if (keys.some(k => !Object.hasOwn(allowed, k))) return reject('extra_arg');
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
 * 长度和敏感信息按对话历史的标准检查，通过的答复下一轮可以原样带回。
 * 兼容服务的密钥不一定有 sk- 前缀，因此另外比对当前配置的原值。
 * 这些检查对写到一半的正文同样成立：已经不合格的，再往下写也不会变合格。
 */
function acceptable(text: string, apiKey: string): boolean {
  return Boolean(text) && text.length <= maxContentLength && !hasSensitive(text) && !leakedMarkup.test(text) &&
    !(apiKey && text.includes(apiKey));
}

/** 末尾可能是密钥的开头，要等后文才能确定。 */
function endsInsideKey(text: string, apiKey: string): boolean {
  return [...apiKey].some((_, i) => i > 0 && text.endsWith(apiKey.slice(0, i)));
}

/** 只接受正常结束的纯文本。 */
function readText({ finish_reason, message }: any, apiKey: string, badReply: string, onBad?: (reason: TraceReason) => void): string {
  const { role = 'assistant', content, refusal, function_call } = message;
  const text = typeof content === 'string' ? content.trim() : '';
  if ((finish_reason && finish_reason !== 'stop') || role !== 'assistant' || refusal || function_call ||
      !acceptable(text, apiKey)) {
    onBad?.('invalid_text');
    throw new Error(badReply);
  }
  return text;
}

/** 强制选工具，不采信模型正文。 */
export async function chooseTool<Name extends string>(
  settings: AgentSettings, messages: AgentMessage<Name>[], tools: FunctionTool<Name>[],
  signal: AbortSignal, send: typeof fetch, errors: ReplyPolicy, onResponse?: OnResponse,
): Promise<ToolCall<Name>> {
  const choice = await requestChoice(settings, messages, tools, 'required', signal, send, errors, onResponse);
  return readCall(choice, tools, errors, reason => onResponse?.({ reason }));
}

/**
 * 由模型决定选工具还是直接答复。只要带了工具调用就按调用校验，不合格时报错，不改用正文。
 * onPartial 见 AgentSession，省略时请求体与原来完全相同。
 */
export async function chooseToolOrText<Name extends string>(
  settings: AgentSettings, messages: AgentMessage<Name>[], tools: FunctionTool<Name>[],
  signal: AbortSignal, send: typeof fetch, errors: ReplyPolicy, onResponse?: OnResponse, onPartial?: (text: string) => void,
): Promise<ToolCall<Name> | { text: string }> {
  const choice = await requestChoice(settings, messages, tools, 'auto', signal, send, errors, onResponse, onPartial && (raw => {
    const text = raw.trimStart();
    if (acceptable(text, settings.apiKey) && !endsInsideKey(text, settings.apiKey)) onPartial(text);
  }));
  const calls = choice?.message?.tool_calls;
  // 没有调用时，兼容服务可能省略该字段，也可能返回 null 或空数组。
  const noCalls = calls == null || (Array.isArray(calls) && !calls.length);
  if (choice?.message && noCalls) return { text: readText(choice, settings.apiKey, errors.badReply, reason => onResponse?.({ reason })) };
  return readCall(choice, tools, errors, reason => onResponse?.({ reason }));
}
