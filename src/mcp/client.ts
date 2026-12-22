import type { JsonObject } from '../core/types.ts';
import type { McpConfig } from './config.ts';
import { isObject } from './schema.ts';

const version = '2025-11-25';
const maxBytes = 1024 * 1024;
const maxPages = 10;
const maxTools = 200;
const maxResult = 4000;
/** 取消通知和关闭会话只尽力而为，不让用户多等。 */
const cleanupMs = 2000;

// 只对外给出固定文案，远端的错误正文、地址和会话标识都不进入异常。
const errors = {
  unavailable: '外部工具服务连接失败或返回异常，本次没有自动重试。',
  timeout: '外部工具响应超时，本次没有自动重试。',
  failed: '外部工具未能完成查询，请调整条件后再试。',
  empty: '外部工具没有返回可显示的文本。',
};

/** 逐块解码，超过上限立即中断。gzip 等压缩回复按解压后的大小计算。 */
async function* decode(res: Response) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > maxBytes) throw new Error(errors.unavailable);
    yield decoder.decode(chunk, { stream: true });
  }
  yield decoder.decode();
}

/** 取出 SSE 的 data。结尾没有空行的事件不完整，按标准丢弃。 */
async function* sseData(res: Response) {
  let rest = '';
  let event = '';
  let data: string[] = [];
  let afterCr = false;
  for await (let text of decode(res)) {
    if (!text) continue;
    // CRLF 可能被拆到两个数据块里。
    if (afterCr && text[0] === '\n') text = text.slice(1);
    afterCr = text.endsWith('\r');
    const lines = text.split(/\r\n|\r|\n/);
    lines[0] = rest + lines[0];
    rest = lines.pop()!;
    for (const line of lines) {
      if (!line) {
        const body = data.join('\n');
        // 空 data 只用于告知事件 ID，其他事件类型不承载 MCP 消息。
        if (body && (!event || event === 'message')) yield body;
        event = '';
        data = [];
        continue;
      }
      const at = line.indexOf(':');
      const name = at < 0 ? line : line.slice(0, at);
      const value = at < 0 ? '' : line.slice(at + 1).replace(/^ /, '');
      if (name === 'data') data.push(value);
      if (name === 'event') event = value;
    }
  }
}

async function* messages(res: Response) {
  const type = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (type === 'text/event-stream') {
    for await (const data of sseData(res)) yield JSON.parse(data);
  } else if (type === 'application/json') {
    let text = '';
    for await (const part of decode(res)) text += part;
    yield JSON.parse(text);
  } else throw new Error(errors.unavailable);
}

/**
 * 建立一个 Streamable HTTP 会话。调用方必须为每步传入带期限的 signal，并在用完后调用 close。
 * 任何一步失败都直接抛错，不重连、不重发。
 */
export async function connectMcp({ url, bearerToken }: McpConfig, signal: AbortSignal) {
  let sessionId: string | undefined;
  let lastId = 0;

  const send = (method: 'POST' | 'DELETE', signal: AbortSignal, message?: JsonObject) => fetch(url, {
    method, signal, redirect: 'error',
    headers: {
      ...(message ? { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' } : {}),
      ...(bearerToken ? { Authorization: 'Bearer ' + bearerToken } : {}),
      ...(message?.method === 'initialize' ? {} : { 'MCP-Protocol-Version': version }),
      ...(sessionId ? { 'MCP-Session-Id': sessionId } : {}),
    },
    body: message && JSON.stringify({ jsonrpc: '2.0', ...message }),
  });

  /** 发送通知或对 ping 的回应，服务器应以 202 接收。 */
  async function notify(message: JsonObject, signal: AbortSignal) {
    const res = await send('POST', signal, message);
    await res.body?.cancel();
    if (res.status !== 202) throw new Error(errors.unavailable);
  }

  async function request(method: string, params: JsonObject, signal: AbortSignal): Promise<JsonObject> {
    const id = ++lastId;
    let res: Response | undefined;
    try {
      res = await send('POST', signal, { id, method, params });
      if (res.status !== 200) throw new Error();
      const header = res.headers.get('mcp-session-id');
      if (method === 'initialize' && header !== null) {
        if (!/^[\x21-\x7e]{1,1024}$/.test(header)) throw new Error();
        sessionId = header;
      }
      for await (const message of messages(res)) {
        if (!isObject(message) || message.jsonrpc !== '2.0') throw new Error();
        if (typeof message.method === 'string') {
          if (!Object.hasOwn(message, 'id')) continue; // 进度、日志等通知
          // 没有声明任何客户端能力，服务器只能发 ping。
          if (message.method !== 'ping') throw new Error();
          await notify({ id: message.id, result: {} }, signal);
          continue;
        }
        if (message.id !== id || 'error' in message || !isObject(message.result)) throw new Error();
        return message.result;
      }
      throw new Error();
    } catch {
      if (!signal.aborted) throw new Error(errors.unavailable);
      // initialize 不允许取消。
      if (method !== 'initialize') {
        await notify({ method: 'notifications/cancelled', params: { requestId: id } }, AbortSignal.timeout(cleanupMs)).catch(() => {});
      }
      throw new Error(errors.timeout);
    } finally {
      // 提前离开时释放连接。读完或已中断的流会拒绝，不影响结果。
      await res?.body?.cancel().catch(() => {});
    }
  }

  async function close() {
    if (!sessionId) return;
    // 服务器可以用 405 表示不支持主动结束，结果不影响本次查询。
    await send('DELETE', AbortSignal.timeout(cleanupMs)).then(res => res.body?.cancel()).catch(() => {});
    sessionId = undefined;
  }

  /** 列出全部工具。超过页数或数量上限时整体失败，不使用残缺的清单。 */
  async function listTools(signal: AbortSignal): Promise<JsonObject[]> {
    const tools: JsonObject[] = [];
    let cursor: unknown;
    for (let page = 0; page < maxPages; page++) {
      const result = await request('tools/list', cursor === undefined ? {} : { cursor }, signal);
      if (!Array.isArray(result.tools) || !result.tools.every(isObject)) throw new Error(errors.unavailable);
      tools.push(...result.tools);
      if (tools.length > maxTools) throw new Error(errors.unavailable);
      cursor = result.nextCursor;
      if (cursor === undefined) return tools;
      if (typeof cursor !== 'string') throw new Error(errors.unavailable);
    }
    throw new Error(errors.unavailable);
  }

  /** 只返回清理过的文本。调用方须先确认工具在白名单内并校验参数。 */
  async function callTool(name: string, args: JsonObject, signal: AbortSignal): Promise<string> {
    const { content, isError = false } = await request('tools/call', { name, arguments: args }, signal);
    if (isError === true) throw new Error(errors.failed);
    if (isError !== false || !Array.isArray(content) || !content.every(isObject)) throw new Error(errors.unavailable);
    const texts = content.filter(item => item.type === 'text').map(item => item.text);
    if (!texts.every(text => typeof text === 'string')) throw new Error(errors.unavailable);
    // 去掉控制字符和会改变显示顺序的不可见字符，保留换行、制表符和表情所需的连接符。
    let text = texts.join('\n\n').replace(/\r\n?/g, '\n').replace(/(?![\n\t\u200c\u200d])[\p{Cc}\p{Cf}]/gu, '').trim();
    // 有些调试服务会回显请求头，先隐去凭据再截断。
    for (const secret of [bearerToken, sessionId]) if (secret) text = text.replaceAll(secret, '***');
    if (!text) throw new Error(errors.empty);
    const chars = [...text];
    return chars.length > maxResult ? chars.slice(0, maxResult).join('') + '…（内容过长，已截断）' : text;
  }

  try {
    const { protocolVersion, capabilities } = await request('initialize', {
      protocolVersion: version, capabilities: {}, clientInfo: { name: 'mcp-client', version: '1.0.0' },
    }, signal);
    if (protocolVersion !== version || !isObject(capabilities) || !isObject(capabilities.tools)) throw new Error(errors.unavailable);
    await notify({ method: 'notifications/initialized' }, signal).catch(() => {
      throw new Error(signal.aborted ? errors.timeout : errors.unavailable);
    });
  } catch (error) {
    await close();
    throw error;
  }
  return { listTools, callTool, close };
}
