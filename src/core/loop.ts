import { chooseTool, chooseToolOrText, defaultBadReply, hasSensitive, maxContentLength } from './client.ts';
import { localTrace, startTrace } from './trace.ts';
import type {
  AgentMessage, AgentSession, AgentSettings, ToolCall, TraceOutcome, TraceSink, TraceUsage,
} from './types.ts';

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
    if (role !== (i % 2 ? 'assistant' : 'user') || typeof content !== 'string' || !content.trim() || content.length > maxContentLength)
      throw new Error('请检查对话格式，每条消息最多 800 字。');
    if (hasSensitive(content)) throw new AgentLoopError('sensitive');
    return { role, content };
  });
}

export async function runAgent<Reply, Name extends string = string>(
  settings: AgentSettings, rawMessages: unknown, session: AgentSession<Reply, Name>,
  { send = fetch, trace = localTrace() }: { send?: typeof fetch; trace?: TraceSink } = {},
): Promise<Reply> {
  const start = startTrace(trace);
  const endRequest = start();
  let rounds = 0;
  // 当前阶段一旦抛错应归入的分类。只看执行到哪一步，不读取异常内容。
  let failure: TraceOutcome = 'invalid_input';
  try {
    const messages: AgentMessage<Name>[] = [
      { role: 'system', content: session.instructions }, ...history(rawMessages),
    ];
    const deadline = AbortSignal.timeout(30_000);
    const ids = new Set<string>();
    const { badReply = defaultBadReply, unavailable } = session;
    for (let round = 0; round < 3; round++) {
      failure = 'error';
      const tools = session.tools();
      rounds = round + 1;

      failure = 'unavailable';
      let usage: TraceUsage | undefined;
      const endModel = start();
      // 查过数据之后必须继续选工具，自然语言答复只在首轮开放。
      const choose = round === 0 && session.onText ? chooseToolOrText : chooseTool;
      let choice: ToolCall<Name> | { text: string };
      try {
        choice = await choose(settings, messages, tools, deadline, send, { badReply, unavailable }, reported => {
          failure = 'bad_reply';
          usage = reported;
        });
        if (deadline.aborted) throw new AgentLoopError('timeout');
        if (!('text' in choice) && ids.has(choice.id)) throw new Error(badReply);
      } catch (error) {
        if (deadline.aborted) failure = 'timeout';
        endModel({ type: 'model', round: rounds, outcome: failure, usage });
        throw error;
      }
      if ('text' in choice) {
        endModel({ type: 'model', round: rounds, outcome: 'ok', usage });
        failure = 'error';
        const reply = session.onText!(choice.text);
        endRequest({ type: 'request', rounds, outcome: 'ok' });
        return reply;
      }
      const call = choice;
      endModel({ type: 'model', round: rounds, outcome: 'ok', tool: call.name, usage });
      ids.add(call.id);

      failure = 'tool_error';
      const { name } = call; // 业务代码会拿到 call，先留下校验过的名称。
      const endTool = start();
      let result: Awaited<ReturnType<typeof session.execute>>;
      try {
        result = await session.execute(call, deadline);
        if (deadline.aborted) throw new AgentLoopError('timeout');
      } catch (error) {
        if (deadline.aborted) failure = 'timeout';
        endTool({ type: 'tool', round: rounds, outcome: failure, tool: name });
        throw error;
      }
      endTool({ type: 'tool', round: rounds, outcome: 'ok', tool: name });
      if ('reply' in result) {
        const { reply } = result;
        endRequest({ type: 'request', rounds, outcome: 'ok' });
        return reply;
      }
      messages.push(call.message, { role: 'tool', tool_call_id: call.id, content: JSON.stringify(result.feedback) });
    }
    failure = 'limit';
    throw new AgentLoopError('limit');
  } catch (error) {
    endRequest({ type: 'request', rounds, outcome: failure });
    throw error;
  }
}
