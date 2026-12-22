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
  badReply?: string;
  unavailable?: string;
};
