import { AgentLoopError } from '../../../core/loop.ts';
import { unavailable } from './client.ts';
import {
  chatPrompt, converse, isDirectLocalTopic, isFollowUp, localAnswer, type ChatHistory, type Topic,
} from './conversation.ts';
import { badReply, bookingError, history } from './prompt.ts';
import type { AgentOptions, AgentReply, AgentSettings } from './types.ts';

/** 选中 explain 或本地识别为普通问答后，只接续服务端同主题问答。 */
export async function explainPlan(
  settings: AgentSettings | (() => AgentSettings), text: string, topic: Topic, previous: ChatHistory | undefined,
  { send, signal, onDelta, deadline }: Pick<AgentOptions, 'send' | 'signal' | 'onDelta'> & { deadline: AbortSignal },
): Promise<{ reply: Extract<AgentReply, { action: 'text' }>; chat: ChatHistory }> {
  const checkActive = () => {
    signal?.throwIfAborted();
    if (deadline.aborted) bookingError(new AgentLoopError('timeout'));
  };
  checkActive();
  const followUp = !!previous && isFollowUp(text);
  const subject = followUp ? previous.topic : topic;
  const messages = history([{ role: 'user', content: text }]);
  let reply: AgentReply;
  if (isDirectLocalTopic(subject) && !followUp) {
    reply = { action: 'text', text: localAnswer(subject) };
  } else {
    if (!send) throw new Error(unavailable);
    const resolved = typeof settings === 'function' ? settings() : settings;
    try {
      reply = await converse(resolved, messages, subject, chatPrompt(subject, followUp), {
        send, signal, deadline,
        onDelta: onDelta && (part => { if (!signal?.aborted && !deadline.aborted) onDelta(part); }),
      });
    } finally {
      checkActive();
    }
  }
  if (reply.action !== 'text') throw new Error(badReply);
  return { reply, chat: { topic: subject } };
}
