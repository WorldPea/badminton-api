import { SessionStore, sessionId } from '../../../core/session.ts';
import type { Topic } from './conversation.ts';
import { agentReply } from './loop.ts';
import { createPlanAssistant } from './planSession.ts';
import { conversationReply, editMaxPrice, statelessReply, type Conversation } from './session.ts';
import type { AgentConfig, AgentOptions, AgentReads, AgentReply, AgentSettings, SessionScope } from './types.ts';

type Running = { stop: () => void; written: Promise<boolean> };

/** 中断后不再发起查询。已经发出的只读查询无法撤回，但不再等它返回。 */
function abortable<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    read().then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** 网页和对照评测共用此入口。版本在创建时固定，会话不跨实例恢复，失败后不换版本重试。 */
export function createBookingAssistant(version: 'legacy' | 'plan', now?: () => number) {
  const sessions = new SessionStore<Conversation>({ now });
  const candidate = version === 'plan' ? createPlanAssistant({ now }) : undefined;
  const running = new Map<string, Set<Running>>();

  async function reply(
    id: string | undefined, settings: () => AgentSettings, config: AgentConfig, messages: unknown, options: AgentOptions,
  ): Promise<AgentReply> {
    sessionId(id);
    if (options.choice !== undefined && (!candidate || !id)) throw new Error('当前会话不支持该选项。');
    const stop = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
    const { reads, readPreferences, send } = options;
    const onDelta = options.onDelta && ((text: string) => { if (!signal.aborted) options.onDelta!(text); });
    const time = options.now ?? now?.();
    const legacy = {
      now: time, readPreferences,
      reads: {
        matrix: date => abortable(signal, () => reads.matrix(date)),
        quote: (date, cells) => abortable(signal, () => reads.quote(date, cells)),
      } satisfies AgentReads,
    };
    const decide = (raw: unknown, topic?: Topic | null) => (reads: AgentReads, readPreferences?: AgentOptions['readPreferences']) =>
      agentReply(settings(), config, raw, { reads, readPreferences, send, now: time, topic, signal, onDelta });
    // 没有会话标识的客户端无法安全沿用计划，继续使用原无状态协议。
    if (!id) return statelessReply(messages, config, legacy, decide(messages));

    const done = candidate
      ? candidate.reply(id, settings, config, messages, { ...options, signal, now: time }).then(reply => ({ reply }))
      : sessions.run(id, previous => conversationReply(previous, messages, config, legacy, decide), signal);
    const run: Running = { stop: () => stop.abort(new DOMException('已停止。', 'AbortError')), written: done.then(() => true, () => false) };
    const pending = running.get(id) ?? new Set<Running>();
    pending.add(run);
    running.set(id, pending);
    try {
      const result = await done;
      if ('error' in result) throw result.error;
      return result.reply;
    } finally {
      pending.delete(run);
      if (!pending.size) running.delete(id);
    }
  }

  return {
    reply,
    async editMaxPrice(id: string, config: AgentConfig, maxPrice: unknown, scope?: SessionScope, revision?: string) {
      if (candidate) return candidate.editMaxPrice(id, config, maxPrice, scope, revision);
      return sessions.run(id, async previous => ({
        value: { ...previous, booking: editMaxPrice(previous?.booking, maxPrice, config) }, result: undefined,
      }));
    },
    restore: candidate?.restore,
    getEpisodeContext: candidate?.getEpisodeContext,
    previewEpisode: candidate?.previewEpisode,
    checkDraft: candidate?.checkDraft,
    separateMemory: candidate?.separateMemory,
    async clear(id: string) {
      if (candidate) return candidate.clear(id);
      return sessions.run(id, async () => ({ value: {}, result: undefined }));
    },
    async stop(id: string) {
      // 先停止这一刻执行中和排队的所有请求，再确认有没有任何一轮写入会话。
      const pending = [...(running.get(id) ?? [])];
      for (const run of pending) run.stop();
      const written = await Promise.all(pending.map(run => run.written));
      return { stopped: pending.length > 0 && !written.some(Boolean) };
    },
  };
}
