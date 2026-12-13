import http2 from 'node:http2';
import zlib from 'node:zlib';

/**
 * MTOP 请求的传输层：对 h5api.m.taobao.com 复用一条 HTTP/2 长连接。
 *
 * 2026-12-09 实测：网关支持 h2；已建好的 h2 连接上一次请求约 16ms，
 * 而 Node 内置 fetch（HTTP/1.1，空闲 4 秒断开）是 41–208ms。准点抢场比的是毫秒，所以默认走 h2。
 * 连接还没建起来（请求一个字节都没发出）时退回 fetch；请求发出后出错一律原样抛出，
 * 由调用方按「结果未知」处理，绝不在这里重发（建单不能重放）。
 */

export type PrefetchLog = {
  status?: number;
  code?: 'HTTP_UNAUTHORIZED' | 'HTTP_FORBIDDEN' | 'HTTP_RATE_LIMITED' | 'CLIENT_CANCELLED' | 'TIMEOUT';
};

export type TransportRequest = {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  /** 仅 H2 请求体写完后通知，不代表服务端已收到。 */
  onSent?: () => void;
  /** 供独立 fetch 预取使用，不取消交易连接。 */
  signal?: AbortSignal;
  /** 每次预取独享，只补充复盘字段，不改变抛给业务层的异常。 */
  prefetchLog?: PrefetchLog;
};

export type TransportResponse = {
  status: number;
  text: string;
  setCookies: string[];
};

export type Transport = (url: string, req: TransportRequest) => Promise<TransportResponse>;

/** 超时错误：和 fetch 的 AbortSignal.timeout 一样叫 TimeoutError */
function timeoutError(ms: number): Error {
  const error = new Error(`请求超时（${ms}ms）`);
  error.name = 'TimeoutError';
  return error;
}

export const fetchTransport: Transport = async (url, req) => {
  const timeout = AbortSignal.timeout(req.timeoutMs);
  const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
  const log = req.prefetchLog;
  try {
    const res = await fetch(url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      signal,
      redirect: req.signal ? 'error' : 'follow',
    });
    if (log) log.status = res.status;
    // 独立预取收到拒绝响应头后即停止，避免读正文超时掩盖限流或认证失败。
    if (req.signal && [401, 403, 429].includes(res.status)) {
      if (log) log.code = res.status === 429 ? 'HTTP_RATE_LIMITED' : res.status === 403 ? 'HTTP_FORBIDDEN' : 'HTTP_UNAUTHORIZED';
      void res.body?.cancel().catch(() => {});
      throw new Error(`库存预取被拒绝（HTTP ${res.status}）`);
    }
    const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
    return {
      status: res.status,
      text: await res.text(),
      setCookies: getSetCookie ? getSetCookie.call(res.headers) : [],
    };
  } catch (error) {
    // 读取正文时超时也可能抛 AbortError，以组合信号的首次中止原因区分。
    if (log && !log.code && signal.aborted && error instanceof Error && error.name === 'AbortError') {
      if (signal.reason?.name === 'TimeoutError') log.code = 'TIMEOUT';
      else if (signal.reason?.name === 'AbortError') log.code = 'CLIENT_CANCELLED';
    }
    throw error;
  }
};

/** 连接阶段的失败：请求还没发出，可以安全地换 fetch 再发 */
class ConnectError extends Error {}

/** 每个 origin 一条 h2 会话；断开（goaway/close/error）后下次请求自动重连 */
export class H2Pool {
  private session: http2.ClientHttp2Session | null = null;
  private connecting: Promise<http2.ClientHttp2Session> | null = null;
  private active = 0;
  private pingTimer: NodeJS.Timeout | null = null;
  private origin: string;

  constructor(origin: string) {
    this.origin = origin;
  }

  private connect(): Promise<http2.ClientHttp2Session> {
    const live = this.session;
    if (live && !live.closed && !live.destroyed) return Promise.resolve(live);
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      const s = http2.connect(this.origin);
      const onConnectError = (error: Error) => {
        this.connecting = null;
        s.destroy();
        reject(new ConnectError(error.message));
      };
      s.once('error', onConnectError);
      s.once('connect', () => {
        s.off('error', onConnectError);
        // 连上之后的会话级错误只让会话作废；进行中的请求各自会收到 stream 错误
        s.on('error', () => this.drop(s));
        s.on('goaway', () => this.drop(s));
        s.on('close', () => this.drop(s));
        if (this.active === 0) s.unref();
        this.session = s;
        this.connecting = null;
        resolve(s);
      });
    });
    return this.connecting;
  }

  private drop(s: http2.ClientHttp2Session): void {
    if (this.session === s) this.session = null;
  }

  async request(path: string, req: TransportRequest): Promise<TransportResponse> {
    const s = await this.connect();
    this.active += 1;
    s.ref();
    try {
      return await this.send(s, path, req);
    } finally {
      this.active -= 1;
      if (this.active === 0 && !s.destroyed) s.unref();
    }
  }

  private send(s: http2.ClientHttp2Session, path: string, req: TransportRequest): Promise<TransportResponse> {
    return new Promise((resolve, reject) => {
      const headers: http2.OutgoingHttpHeaders = {
        ':method': req.method,
        ':path': path,
        accept: '*/*',
        'accept-encoding': 'gzip',
      };
      for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
      if (req.body !== undefined) headers['content-length'] = Buffer.byteLength(req.body);

      let stream: http2.ClientHttp2Stream;
      try {
        stream = s.request(headers, { endStream: req.body === undefined });
      } catch (error) {
        // 会话已关闭等同步错误：流没建成，请求没发出
        this.drop(s);
        reject(new ConnectError((error as Error).message));
        return;
      }
      let status = 0;
      let setCookies: string[] = [];
      let gzip = false;
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => {
        stream.close(http2.constants.NGHTTP2_CANCEL);
        reject(timeoutError(req.timeoutMs));
      }, req.timeoutMs);

      stream.on('response', (h) => {
        status = Number(h[':status']);
        const sc = h['set-cookie'];
        setCookies = Array.isArray(sc) ? sc : sc ? [String(sc)] : [];
        gzip = String(h['content-encoding'] ?? '').includes('gzip');
      });
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        clearTimeout(timer);
        try {
          const raw = Buffer.concat(chunks);
          resolve({ status, text: (gzip ? zlib.gunzipSync(raw) : raw).toString('utf8'), setCookies });
        } catch (error) {
          reject(error);
        }
      });
      stream.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      if (req.body !== undefined) {
        const sent = req.onSent;
        if (sent) stream.once('finish', () => {
          if (stream.closed || stream.destroyed || stream.errored || stream.aborted) return;
          try {
            const pending: unknown = sent();
            if (pending instanceof Promise) void pending.catch(() => {});
          } catch { /* 预取异常不影响在途请求 */ }
        });
        stream.end(req.body);
      }
    });
  }

  /** 冲刺期保活：每隔一段时间发 h2 PING（不是业务请求，不占接口配额） */
  keepWarm(everyMs: number, untilMs: number): void {
    this.stopWarm();
    const tick = () => {
      if (Date.now() >= untilMs) return this.stopWarm();
      this.connect()
        .then((s) => s.ping(() => {}))
        .catch(() => {});
    };
    tick();
    this.pingTimer = setInterval(tick, everyMs);
    this.pingTimer.unref();
  }

  stopWarm(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }
}

export const MTOP_ORIGIN = 'https://h5api.m.taobao.com';
export const mtopPool = new H2Pool(MTOP_ORIGIN);

/** 默认传输：网关走 h2 长连接；h2 连不上（请求未发出）时退回 fetch */
export const defaultTransport: Transport = async (url, req) => {
  const u = new URL(url);
  if (u.origin !== MTOP_ORIGIN) return fetchTransport(url, req);
  try {
    return await mtopPool.request(u.pathname + u.search, req);
  } catch (error) {
    if (error instanceof ConnectError) return fetchTransport(url, req);
    throw error;
  }
};
