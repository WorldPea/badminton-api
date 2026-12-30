import { createHash } from 'node:crypto';
import { observationTiming, observeRequest, type RequestObservation } from './requestObservation.ts';
import { defaultTransport, type Transport, type TransportResponse } from './transport.ts';

/**
 * 阿里 MTOP 网关客户端。
 *
 * 全部行为来自 2026-12-08 的四轮抓包（387 次调用）和 wxapkg 解包源码：
 * - URL: https://h5api.m.taobao.com/h5/{api 全小写}/{v}/2.0/?{query}
 * - sign = md5(token & t & appKey & data)，token 取 c 参数里 "_" 之前的部分
 * - 业务参数 data 放 query（GET）或表单体（POST）；顶层数组/对象要再 JSON.stringify 一次
 * - 令牌失效时响应体里带新的 c，只有只读请求自动重签再发
 */

export type Credentials = {
  xCentreToken: string;
  altySsoToken: string;
  /** 形如 `<token>_<过期毫秒>;<enc>`，即网页版 `_m_h5_tk;_m_h5_tk_enc` */
  c: string;
  updatedAt?: string;
  source?: string;
  accountKey?: string;
};

export type MtopEnvelope<T> = {
  api: string;
  v: string;
  ret: string[];
  data: T;
  raw: Record<string, unknown>;
};

export type RequestOptions = {
  method?: 'GET' | 'POST';
  /** 退款、关单也是 GET，不能按 HTTP 方法判断能否重放。 */
  mutation?: boolean;
  /** 额外请求头，例如下单的 sign */
  headers?: Record<string, string>;
};

const APP_KEY = '12574478';
const JSV = '2.4.12';
const HOST = 'h5api.m.taobao.com';
const APPID = 'wx447e7b2dfdcedc89';
const REFERER = `https://servicewechat.com/${APPID}/398/page-frame.html`;

export const DEFAULT_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) ' +
  'NetType/WIFI MiniProgramEnv/Mac MacWechat/WMPF MacWechat/3.8.7(0x13080712) ' +
  'UnifiedPCMacWechat(0xf2641f50) XWEB/25755';

const TOKEN_ERRORS = ['TOKEN_ILLEGAL', 'TOKEN_EMPTY', 'TOKEN_EXOIRED', 'TOKEN_EXPIRED'];
const LOGIN_ERRORS = ['NO_LOGIN', 'SESSION_EXPIRED', 'SESSION_EXOIRED'];

export class MtopError extends Error {
  api: string;
  ret: string[];
  detail?: unknown;

  constructor(message: string, api: string, ret: string[], detail?: unknown) {
    super(message);
    this.name = 'MtopError';
    this.api = api;
    this.ret = ret;
    this.detail = detail;
  }
}

export class LoginExpiredError extends MtopError {
  constructor(api: string, ret: string[], detail?: unknown) {
    super(
      `登录态失效（x-centre-token 过期或被顶掉）。重新抓一次请求再导入：npm run token`,
      api,
      ret,
      detail,
    );
    this.name = 'LoginExpiredError';
  }
}

export function md5(input: string): string {
  return createHash('md5').update(input, 'utf8').digest('hex');
}

/**
 * 复刻小程序 mtop 包装层里的 D()：顶层值为数组/对象时再 JSON.stringify 一次，
 * 也就是抓包里看到的 "reserveItems":"[{\"reserveId\":...}]" 这种双重编码。
 */
export function encodeData(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    out[key] = value !== null && typeof value === 'object' ? JSON.stringify(value) : value;
  }
  return out;
}

/** 从 c 里取出用于签名的 token（去掉 _过期时间） */
export function tokenFromC(c: string): string {
  const head = c.split(';')[0] ?? '';
  const idx = head.lastIndexOf('_');
  return idx > 0 ? head.slice(0, idx) : head;
}

function parseCookies(getSetCookie: string[]): Record<string, string> {
  const jar: Record<string, string> = {};
  for (const raw of getSetCookie) {
    const pair = raw.split(';')[0] ?? '';
    const eq = pair.indexOf('=');
    if (eq > 0) jar[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return jar;
}

export class MtopClient {
  credentials: Credentials;
  private ua: string;
  private timeoutMs: number;
  private verbose: boolean;
  /** 最近一次请求耗时（毫秒），用于观察抢场时的网络状况 */
  lastLatencyMs = 0;

  private onRenew?: (c: string) => void;
  private retryToken: boolean;
  private observe?: (event: RequestObservation) => void;
  private transport: Transport;

  constructor(
    credentials: Credentials,
    options: {
      ua?: string;
      timeoutMs?: number;
      verbose?: boolean;
      /** c 被网关换新时回调，用来把新 c 落盘，省掉下次启动的一次失败重试 */
      onRenew?: (c: string) => void;
      /** 复盘补采有独立次数上限，令牌失效后不重发。 */
      retryToken?: boolean;
      observe?: (event: RequestObservation) => void;
      /** 缺省走 h2 长连接（见 transport.ts），单测可注入 */
      transport?: Transport;
    } = {},
  ) {
    this.credentials = credentials;
    this.ua = options.ua ?? DEFAULT_UA;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.verbose = options.verbose ?? false;
    this.onRenew = options.onRenew;
    this.retryToken = options.retryToken ?? true;
    this.observe = options.observe;
    this.transport = options.transport ?? defaultTransport;
  }

  get token(): string {
    return tokenFromC(this.credentials.c);
  }

  async call<T = unknown>(
    api: string,
    v: string,
    data: Record<string, unknown> = {},
    options: RequestOptions = {},
  ): Promise<MtopEnvelope<T>> {
    const method = options.method ?? 'GET';
    const payload = JSON.stringify(encodeData(data));
    let renewed = false;

    for (;;) {
      const sentC = this.credentials.c;
      const t = String(Date.now());
      const sign = md5(`${this.token}&${t}&${APP_KEY}&${payload}`);
      const params = new URLSearchParams({
        jsv: JSV,
        appKey: APP_KEY,
        t,
        sign,
        c: sentC,
        dataType: 'json',
        api,
        v,
        type: 'originaljson',
      });
      let url = `https://${HOST}/h5/${api.toLowerCase()}/${v}/2.0/?${params.toString()}`;

      const headers: Record<string, string> = {
        'User-Agent': this.ua,
        Referer: REFERER,
        xweb_xhr: '1',
        'x-tap': 'wx',
        appid: APPID,
        'x-centre-token': this.credentials.xCentreToken,
        alty_sso_token: this.credentials.altySsoToken,
        ssoToken: '',
        ...(options.headers ?? {}),
      };

      let body: string | undefined;
      if (method === 'GET') {
        url += `&data=${encodeURIComponent(payload)}`;
      } else {
        body = new URLSearchParams({ data: payload }).toString();
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
      }

      const started = Date.now();
      const begin = this.observe ? performance.now() : 0;
      let res: TransportResponse;
      try {
        const pending = this.transport(url, { method, headers, body, timeoutMs: this.timeoutMs });
        if (this.observe) observeRequest(this.observe, api, data, observationTiming(begin));
        res = await pending;
      } catch (error) {
        if (this.observe) observeRequest(this.observe, api, data, {
          ...observationTiming(begin, performance.now()),
          code: error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK_ERROR',
        });
        throw error;
      }
      const received = Date.now();
      this.lastLatencyMs = received - started;
      const timing = this.observe
        ? { ...observationTiming(begin, performance.now()), status: res.status }
        : undefined;

      const text = res.text;
      let json: Record<string, unknown>;
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        if (this.observe && timing) observeRequest(this.observe, api, data, { ...timing, code: 'INVALID_JSON' });
        throw new MtopError(
          `${api} 返回的不是 JSON（HTTP ${res.status}）`,
          api,
          [],
        );
      }

      if (this.observe && timing) observeRequest(this.observe, api, data, timing, json);
      const ret = Array.isArray(json.ret) ? (json.ret as string[]) : [];
      const joined = ret.join(',');
      if (this.verbose) {
        const code = joined.split('::', 1)[0];
        console.error(`[mtop] ${api} ${v} -> ${/^[A-Z_]{1,96}$/.test(code) ? code : 'UNKNOWN'} (${this.lastLatencyMs}ms)`);
      }

      if (joined.startsWith('SUCCESS')) {
        return { api, v, ret, data: json.data as T, raw: json };
      }

      // 写操作只更新令牌供后续请求使用，原错误返回给业务层核对。
      if (!renewed && TOKEN_ERRORS.some((e) => joined.includes(e))) {
        const nextC = typeof json.c === 'string' && json.c ? json.c : this.cFromSetCookie(res);
        if (nextC) {
          if (this.credentials.c === sentC) {
            this.credentials.c = nextC;
            this.onRenew?.(nextC);
          }
          renewed = true;
          if (this.retryToken && !options.mutation) continue;
        }
      }

      if (LOGIN_ERRORS.some((e) => joined.includes(e))) {
        throw new LoginExpiredError(api, ret, json);
      }

      throw new MtopError(`接口 ${api} 调用失败：${joined || '无 ret'}`, api, ret, json);
    }
  }

  private cFromSetCookie(res: TransportResponse): string | null {
    const jar = parseCookies(res.setCookies);
    const tk = jar['_m_h5_tk'];
    const enc = jar['_m_h5_tk_enc'];
    return tk && enc ? `${tk};${enc}` : null;
  }
}
