import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolRejectedError } from '../core/registry.ts';
import type { JsonObject } from '../core/types.ts';
import { loadServerConfig, type ServerConfig } from './config.ts';
import { createQueries, registry, type Dependencies, type Reply } from './tools.ts';
import { readSettings, venueApi } from './venue.ts';

const versions = ['2025-11-25', '2025-06-18'];
const deadlineMs = 5000;
const maxRequest = 16 * 1024;
const maxResponse = 32 * 1024;
const digest = (value: string) => createHash('sha256').update(value).digest();
const object = (v: unknown): v is JsonObject => v !== null && typeof v === 'object' && !Array.isArray(v);
type Id = number | string;
const validId = (id: unknown): id is Id => typeof id === 'string' || Number.isSafeInteger(id);
const rpcError = (code: number, message: string, id?: Id) => ({ jsonrpc: '2.0', id, error: { code, message } });
const success = (id: Id, result: JsonObject) => ({ jsonrpc: '2.0', id, result });
const toolResult = (id: Id, { text, isError = false }: Reply) =>
  success(id, { content: [{ type: 'text', text }], isError });

function send(res: http.ServerResponse, status: number, body?: JsonObject) {
  if (res.destroyed || res.writableEnded) return;
  if (body === undefined) return res.writeHead(status).end();
  let json = JSON.stringify(body);
  if (Buffer.byteLength(json) > maxResponse) {
    json = JSON.stringify(toolResult(body.id as Id, { text: '结果过长，请缩小查询范围。', isError: true }));
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(json);
}

function acceptsBoth(accept = ''): boolean {
  const types = accept.toLowerCase().split(',').map(item => {
    const [type, ...params] = item.split(';').map(part => part.trim());
    for (const param of params) {
      if (!/^q\s*=/.test(param)) continue;
      const q = param.slice(param.indexOf('=') + 1).trim();
      if (!/^(1(?:\.0{0,3})?|0\.\d{1,3})$/.test(q) || Number(q) === 0) return '';
    }
    return type;
  });
  return types.includes('application/json') && types.includes('text/event-stream');
}

async function parseBody(req: http.IncomingMessage, res: http.ServerResponse): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxRequest) {
      res.setHeader('Connection', 'close');
      send(res, 413);
      return;
    }
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

export function createMcpServer(config: ServerConfig, deps: Dependencies): http.Server {
  const expected = digest(config.bearerToken);
  const queries = createQueries(deps);
  // 不分配会话，只在工具执行期间保留取消入口。
  const pending = new Map<Id, AbortController>();

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, controller: AbortController) {
    const { host, origin, authorization, accept } = req.headers;
    const port = req.socket.localPort;
    const local = host?.toLowerCase();
    if (req.headersDistinct.host?.length !== 1 ||
        !['127.0.0.1', 'localhost'].some(h => local === `${h}:${port}` || (port === 80 && local === h)) ||
        (origin !== undefined && origin.toLowerCase() !== `http://${local}`)) return send(res, 403);
    const token = authorization?.match(/^Bearer +([\x21-\x7e]+)$/i)?.[1];
    if (!token || req.headersDistinct.authorization?.length !== 1 || !timingSafeEqual(digest(token), expected)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return send(res, 401);
    }
    if (req.url !== '/mcp') return send(res, 404);
    const version = req.headers['mcp-protocol-version'];
    if (version !== undefined && (typeof version !== 'string' || !versions.includes(version))) return send(res, 400);
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return send(res, 405);
    }
    if (!acceptsBoth(accept)) return send(res, 406);
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return send(res, 415);
    if (Number(req.headers['content-length']) > maxRequest) {
      res.setHeader('Connection', 'close');
      return send(res, 413);
    }

    let body: unknown;
    try {
      body = await parseBody(req, res);
    } catch {
      return send(res, 400, rpcError(-32700, 'JSON 无效'));
    }
    if (res.writableEnded || controller.signal.aborted) return;
    if (!object(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string' ||
        'result' in body || 'error' in body || ('id' in body && !validId(body.id))) {
      return send(res, 400, rpcError(-32600, '请求无效'));
    }
    const { method, id, params = {} } = body;
    // 无状态时缺头视作 2025-03-26，该版要求接收批量消息，本服务未实现。
    if (method !== 'initialize' && !version) return send(res, 400);
    if (!validId(id)) {
      if (!object(params) || !method.startsWith('notifications/')) return send(res, 400);
      if (method === 'notifications/cancelled' && validId(params.requestId) &&
          (params.reason === undefined || typeof params.reason === 'string')) pending.get(params.requestId)?.abort();
      return send(res, 202);
    }
    const invalid = () => send(res, 200, rpcError(-32602, '请求参数无效', id));
    if (!object(params) || ('_meta' in params && !object(params._meta))) return invalid();
    if (method === 'initialize') {
      const { protocolVersion, clientInfo, capabilities } = params;
      if (typeof protocolVersion !== 'string' || !protocolVersion || !object(capabilities) || !object(clientInfo) ||
          typeof clientInfo.name !== 'string' || typeof clientInfo.version !== 'string') return invalid();
      return send(res, 200, success(id, {
        protocolVersion: versions.includes(protocolVersion) ? protocolVersion : versions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'badminton-readonly', version: '1.0.0' },
      }));
    }
    if (method === 'ping') return send(res, 200, success(id, {}));
    const session = registry.session(queries, () => config.tools);
    if (method === 'tools/list') {
      if (params.cursor !== undefined) return invalid();
      const tools = session.tools().map(({ function: { name, description, parameters } }) => ({
        name, description, inputSchema: parameters, annotations: { readOnlyHint: true, destructiveHint: false },
      }));
      return send(res, 200, success(id, { tools }));
    }
    if (method !== 'tools/call') return send(res, 200, rpcError(-32601, '未知方法', id));
    const { name, arguments: args = {} } = params;
    if (typeof name !== 'string' || !object(args) || Object.keys(params).some(k => !['name', 'arguments', '_meta'].includes(k))) return invalid();
    if (pending.has(id)) return send(res, 400, rpcError(-32600, '请求编号重复', id));
    session.tools();
    pending.set(id, controller);
    const { signal } = controller;
    try {
      const result = await Promise.race([
        session.execute({ name, args }, signal),
        new Promise<undefined>(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true })),
      ]);
      if (!result || signal.aborted) {
        if (signal.reason?.name === 'TimeoutError') return send(res, 200, toolResult(id, { text: '查询超时。', isError: true }));
        return send(res, 204);
      }
      return send(res, 200, toolResult(id, result));
    } catch (error) {
      if (error instanceof ToolRejectedError) {
        if (error.reason !== 'arguments') return send(res, 200, rpcError(-32602, '未知工具', id));
        if (version === '2025-06-18') return invalid();
        return send(res, 200, toolResult(id, { text: '请检查工具参数、日期和时段。', isError: true }));
      }
      return send(res, 200, toolResult(id, { text: '查询失败。', isError: true }));
    } finally {
      pending.delete(id);
    }
  }

  return http.createServer({ requestTimeout: deadlineMs, headersTimeout: deadlineMs, connectionsCheckingInterval: 1000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new DOMException('请求超时', 'TimeoutError'));
      if (!req.complete && !res.headersSent && !res.destroyed) {
        res.setHeader('Connection', 'close');
        send(res, 408);
      }
    }, deadlineMs);
    res.once('close', () => {
      clearTimeout(timer);
      controller.abort();
    });
    handle(req, res, controller).catch(() => send(res, 500, rpcError(-32603, '服务异常')));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // 终端环境可能关掉了证书校验。这里要带着登录凭据访问场馆，显式恢复。
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  try {
    if (process.argv.length !== 2) throw new Error();
    const config = loadServerConfig();
    const server = createMcpServer(config, { settings: readSettings, api: venueApi });
    server.on('error', () => {
      console.error('只读 MCP 服务监听失败。');
      process.exitCode = 1;
    });
    server.listen(config.port, '127.0.0.1', () => console.log('只读 MCP 服务已启动。'));
  } catch {
    console.error('只读 MCP 服务未启用或配置无效。');
    process.exitCode = 1;
  }
}
