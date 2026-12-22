export type JsonObject = Record<string, unknown>;
export type AgentSettings = { url: URL; model: string; apiKey: string };

export type FunctionTool<Name extends string = string> = {
  type: 'function';
  function: {
    name: Name;
    description: string;
    parameters: { type: 'object'; properties: JsonObject; required: string[]; additionalProperties: false };
  };
};

/** 只保留下一轮必须回传的工具调用信息，模型正文不会进入对话历史。 */
export type ToolCall<Name extends string = string> = {
  id: string;
  name: Name;
  args: JsonObject;
  message: {
    role: 'assistant';
    content: null;
    tool_calls: [{ id: string; type: 'function'; function: { name: Name; arguments: string } }];
  };
};

export type AgentMessage<Name extends string = string> =
  | { role: 'system' | 'user' | 'assistant'; content: string }
  | ToolCall<Name>['message']
  | { role: 'tool'; tool_call_id: string; content: string };

/** 每次请求创建一个会话。reply 直接交给调用方，只有 feedback 会回传模型。 */
export type AgentSession<Reply, Name extends string = string> = {
  instructions: string;
  tools: () => FunctionTool<Name>[];
  execute: (call: ToolCall<Name>, signal: AbortSignal) => Promise<{ reply: Reply } | { feedback: JsonObject }>;
  /** 提供后，首轮允许模型不选工具而直接答复，校验过的正文交给它转成 reply。省略时每轮都必须选工具。 */
  onText?: (text: string) => Reply;
  badReply?: string;
  unavailable?: string;
};

export type TraceOutcome =
  | 'ok' | 'invalid_input' | 'unavailable' | 'bad_reply' | 'timeout' | 'tool_error' | 'limit' | 'error';
export type TraceUsage = { inputTokens?: number; outputTokens?: number };

/** 只含固定分类、计数和白名单工具名。不要加入消息、参数、结果或异常信息。 */
export type TraceStep =
  | { type: 'model'; round: number; outcome: TraceOutcome; tool?: string; usage?: TraceUsage }
  | { type: 'tool'; round: number; outcome: TraceOutcome; tool: string }
  | { type: 'request'; rounds: number; outcome: TraceOutcome };
export type TraceEvent = TraceStep & { requestId: string; at: string; ms: number };

/** 同步调用且不等待返回的 Promise，抛错和拒绝都会被忽略。 */
export type TraceSink = (event: TraceEvent) => unknown;
