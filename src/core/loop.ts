import { chooseTool, chooseToolOrText, defaultBadReply, hasSensitive, maxContentLength } from './client.ts';
import { runForModel } from './permission.ts';
import { localTrace, startTrace } from './trace.ts';
import type {
  AgentMessage, AgentSession, AgentSettings, ToolCall, TraceOutcome, TraceReason, TraceSink, TraceUsage,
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

/** signal 由用户停止或断开连接触发。中断后取消模型请求，不再执行工具，并抛出 signal.reason，不当成模型故障。 */
export async function runAgent<Reply, Name extends string = string>(
  settings: AgentSettings, rawMessages: unknown, session: AgentSession<Reply, Name>,
  { send = fetch, trace = localTrace(), signal, deadline }: {
    send?: typeof fetch; trace?: TraceSink; signal?: AbortSignal; deadline?: AbortSignal;
  } = {},
): Promise<Reply> {
  const start = startTrace(trace);
  const endRequest = start();
  let rounds = 0;
  // 当前阶段一旦抛错应归入的分类。只看执行到哪一步，不读取异常内容。
  let failure: TraceOutcome = 'invalid_input';
  /** 期限和中断优先于当前阶段的分类。 */
  const outcome = () => signal?.aborted ? 'aborted' : deadline?.aborted ? 'timeout' : failure;
  try {
    const messages: AgentMessage<Name>[] = [
      { role: 'system', content: session.instructions }, ...history(rawMessages),
    ];
    deadline ??= AbortSignal.timeout(30_000);
    const cancel = signal ? AbortSignal.any([deadline, signal]) : deadline;
    const ids = new Set<string>();
    const { badReply = defaultBadReply, unavailable } = session;
    for (let round = 0; round < 3; round++) {
      failure = 'error';
      signal?.throwIfAborted();
      if (deadline.aborted) throw new AgentLoopError('timeout');
      const tools = session.tools();
      rounds = round + 1;

      failure = 'unavailable';
      let usage: TraceUsage | undefined;
      let status: number | undefined;
      let reason: TraceReason | undefined;
      const endModel = start();
      // 查过数据之后必须继续选工具，自然语言答复只在首轮开放。
      const choose = round === 0 && session.onText ? chooseToolOrText : chooseTool;
      let choice: ToolCall<Name> | { text: string };
      try {
        choice = await choose(settings, messages, tools, cancel, send, { badReply, unavailable, strictToolReply: session.strictToolReply }, reported => {
          if (reported.usage !== undefined) usage = reported.usage;
          if (reported.status !== undefined) status = reported.status;
          if (reported.reason !== undefined) reason = reported.reason;
          if (!reported.status && reported.reason !== 'network' && reported.reason !== 'invalid_body') failure = 'bad_reply';
        }, session.onPartial);
        signal?.throwIfAborted();
        if (deadline.aborted) throw new AgentLoopError('timeout');
        if (!('text' in choice) && ids.has(choice.id)) {
          reason = 'duplicate_id';
          throw new Error(badReply);
        }
      } catch (error) {
        failure = outcome();
        const isFailureWithDiag = failure === 'unavailable' || failure === 'bad_reply';
        endModel({
          type: 'model', round: rounds, outcome: failure, usage,
          ...(isFailureWithDiag && status !== undefined ? { status } : {}),
          ...(isFailureWithDiag && reason !== undefined ? { reason } : {}),
        });
        throw error;
      }
      if ('text' in choice) {
        endModel({ type: 'model', round: rounds, outcome: 'ok', usage });
        failure = 'error';
        const { text } = choice;
        const reply = await runForModel(() => session.onText!(text));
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
        result = await runForModel(() => session.execute(call, cancel));
        signal?.throwIfAborted();
        if (deadline.aborted) throw new AgentLoopError('timeout');
      } catch (error) {
        endTool({ type: 'tool', round: rounds, outcome: failure = outcome(), tool: name });
        throw error;
      }
      endTool({ type: 'tool', round: rounds, outcome: 'ok', tool: name });
      if ('reply' in result) {
        // reply 本身也可能是可等待对象，必须在相同的权限范围内解析。
        const reply = await runForModel(() => result.reply);
        endRequest({ type: 'request', rounds, outcome: 'ok' });
        return reply;
      }
      messages.push(call.message, { role: 'tool', tool_call_id: call.id, content: JSON.stringify(result.feedback) });
    }
    failure = 'limit';
    throw new AgentLoopError('limit');
  } catch (error) {
    endRequest({ type: 'request', rounds, outcome: signal?.aborted ? 'aborted' : failure });
    signal?.throwIfAborted();
    throw error;
  }
}
