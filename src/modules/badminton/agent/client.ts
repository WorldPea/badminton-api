import * as core from '../../../core/client.ts';
import { badReply } from './prompt.ts';
import type { AgentMessage, AgentSettings, FunctionTool, JsonObject, ToolCall } from './types.ts';

export type { FunctionTool } from './types.ts';

export const unavailable = '订场助手暂时不可用，请稍后再试或使用主页面订场。';

export function agentSettings(raw: JsonObject): AgentSettings {
  try {
    return core.agentSettings(raw);
  } catch {
    throw new Error(unavailable);
  }
}

export function loadAgentSettings(): AgentSettings {
  try {
    return core.loadAgentSettings('badminton');
  } catch {
    throw new Error(unavailable);
  }
}

export function chooseTool(
  settings: AgentSettings, messages: AgentMessage[], tools: FunctionTool[],
  signal: AbortSignal, send: typeof fetch,
): Promise<ToolCall> {
  return core.chooseTool(settings, messages, tools, signal, send, { badReply, unavailable });
}
