import { chooseTool, defaultBadReply } from './client.ts';
import type { AgentMessage, AgentSession, AgentSettings } from './types.ts';

const errors = {
  sensitive: '请移除手机号、长号码或密钥后再发。',
  timeout: '查询超时，请稍后再试。',
  limit: '本轮查询未完成，请简化条件再试。',
};

export class AgentLoopError extends Error {
  readonly code: keyof typeof errors;

  constructor(code: keyof typeof errors) {
    super(errors[code]);
    this.code = code;
  }
}

/** 只把校验过的角色和正文传给模型，工具结果由本次服务端循环生成。 */
export function history(raw: unknown) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 11 || raw.length % 2 !== 1) throw new Error('对话格式有误，请新建对话。');
  return Array.from(raw, (message, i) => {
    const { role, content } = message ?? {};
    if (role !== (i % 2 ? 'assistant' : 'user') || typeof content !== 'string' || !content.trim() || content.length > 800)
      throw new Error('请检查对话格式，每条消息最多 800 字。');
    if (/1[3-9]\d{9}|\d{15,}/.test(content.replace(/[\s-]/g, '')) ||
        /sk-[\w-]{8,}|api[ _-]?key|cookie|bearer|token\s*[=:]|SCT[\da-z]{10,}/i.test(content))
      throw new AgentLoopError('sensitive');
    return { role, content };
  });
}

export async function runAgent<Reply, Name extends string = string>(
  settings: AgentSettings, rawMessages: unknown, session: AgentSession<Reply, Name>,
  { send = fetch }: { send?: typeof fetch } = {},
): Promise<Reply> {
  const messages: AgentMessage<Name>[] = [
    { role: 'system', content: session.instructions }, ...history(rawMessages),
  ];
  const deadline = AbortSignal.timeout(30_000);
  const ids = new Set<string>();
  const { badReply = defaultBadReply, unavailable } = session;
  for (let round = 0; round < 3; round++) {
    const call = await chooseTool(settings, messages, session.tools(), deadline, send, { badReply, unavailable });
    if (deadline.aborted) throw new AgentLoopError('timeout');
    if (ids.has(call.id)) throw new Error(badReply);
    ids.add(call.id);

    const result = await session.execute(call, deadline);
    if (deadline.aborted) throw new AgentLoopError('timeout');
    if ('reply' in result) return result.reply;
    messages.push(call.message, { role: 'tool', tool_call_id: call.id, content: JSON.stringify(result.feedback) });
  }
  throw new AgentLoopError('limit');
}
