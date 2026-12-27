import { AgentLoopError } from '../../../core/loop.ts';
import { unavailable } from './client.ts';
import { conversationPrompt, followUpPrompt, isFollowUp, localAnswer, type Topic } from './conversation.ts';
import { converse } from './loop.ts';
import { badReply, bookingError, history } from './prompt.ts';
import { rememberChat, type ChatMessage, type Conversation } from './session.ts';
import type { AgentOptions, AgentReply, AgentSettings } from './types.ts';

/** 选中 explain 后只接续服务端同主题问答。和第一次工具选择共用截止时间。 */
export async function explainPlan(
  settings: AgentSettings, text: string, topic: Topic, previous: Conversation['chat'],
  { send, signal, onDelta, deadline }: Pick<AgentOptions, 'send' | 'signal' | 'onDelta'> & { deadline: AbortSignal },
): Promise<{ reply: Extract<AgentReply, { action: 'text' }>; chat: NonNullable<Conversation['chat']> }> {
  const checkActive = () => {
    signal?.throwIfAborted();
    if (deadline.aborted) bookingError(new AgentLoopError('timeout'));
  };
  checkActive();
  const followUp = previous && isFollowUp(text);
  const subject = followUp ? previous.topic : topic;
  const kept = previous?.topic === subject ? previous.messages : [];
  const messages = history([...kept, { role: 'user', content: text }]) as ChatMessage[];
  let reply: AgentReply;
  if (subject === 'capability' && !followUp) {
    reply = { action: 'text', text: localAnswer(subject) };
  } else {
    if (!send) throw new Error(unavailable);
    const prompt = followUp ? conversationPrompt + '\n' + followUpPrompt : conversationPrompt;
    try {
      reply = await converse(settings, messages, subject, prompt, {
        send, signal, deadline,
        onDelta: onDelta && (part => { if (!signal?.aborted && !deadline.aborted) onDelta(part); }),
      });
    } finally {
      checkActive();
    }
  }
  if (reply.action !== 'text') throw new Error(badReply);
  return { reply, chat: rememberChat([...messages, { role: 'assistant', content: reply.text }], subject) };
}
