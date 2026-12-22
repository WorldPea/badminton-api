type Entry<Value> = { value?: Value; usedAt: number; pending: number; tail: Promise<unknown> };

export const sessionHeader = 'x-agent-session';

/** 省略请求头时返回 undefined，按无会话的旧请求处理。 */
export function sessionId(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[\w-]{16,64}$/.test(value)) throw new Error('会话标识无效，请新建对话。');
  return value;
}

/**
 * 进程内的短期会话，不落盘。每个业务模块各建一个实例，相同标识在不同模块中互不可见。
 * 同一会话的请求按到达顺序逐个执行，不同会话互不等待。
 */
export class SessionStore<Value> {
  readonly #entries = new Map<string, Entry<Value>>();
  readonly #ttlMs: number;
  readonly #capacity: number;
  readonly #now: () => number;

  constructor({ ttlMs = 30 * 60_000, capacity = 100, now = Date.now } = {}) {
    this.#ttlMs = ttlMs;
    this.#capacity = capacity;
    this.#now = now;
  }

  get size() {
    return this.#entries.size;
  }

  /**
   * task 抛错时保留原值，后面排队的请求照常执行。
   * 写入前最后检查一次 signal，中间没有异步步骤：返回的 Promise 成功就是已经写入，失败就是没有写入。
   */
  run<Result>(
    id: string, task: (value: Value | undefined) => Promise<{ value: Value; result: Result }>, signal?: AbortSignal,
  ): Promise<Result> {
    this.#prune();
    const entry: Entry<Value> = this.#entries.get(id) ?? { usedAt: this.#now(), pending: 0, tail: Promise.resolve() };
    // Map 保持插入顺序，重新插入后最久未用的会话排在最前。
    this.#entries.delete(id);
    this.#entries.set(id, entry);
    entry.pending++;
    const current = entry.tail.then(async () => {
      try {
        signal?.throwIfAborted();
        const { value, result } = await task(entry.value);
        signal?.throwIfAborted();
        entry.value = value;
        return result;
      } finally {
        entry.usedAt = this.#now();
        entry.pending--;
        if (!entry.pending && entry.value === undefined) this.#entries.delete(id);
        this.#prune();
      }
    });
    entry.tail = current.catch(() => {});
    return current;
  }

  /** 正在处理的会话不清理，否则同一标识会出现两份状态。 */
  #prune() {
    const expired = this.#now() - this.#ttlMs;
    for (const [id, entry] of this.#entries) {
      if (!entry.pending && entry.usedAt <= expired) this.#entries.delete(id);
    }
    for (const [id, entry] of this.#entries) {
      if (this.#entries.size <= this.#capacity) break;
      if (!entry.pending) this.#entries.delete(id);
    }
  }
}
