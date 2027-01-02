import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sessionHeader, sessionId } from './core/session.ts';
import { runtime, runtimeLabel } from './core/runtime.ts';
import { webLogin } from './core/webLogin.ts';
import { loadModules, type BusinessModule, type Live, type WebSession } from './modules.ts';

delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(root, 'public');

const PORT = Number(process.argv[process.argv.indexOf('--port') + 1]) || 8790;
const HOST = '127.0.0.1';
const authorize = webLogin(process.argv.includes('--require-login'), process.env.BADMINTON_WEB_ORIGIN);

const modules = await loadModules();
const enabled = [...modules.values()];
const homeModule = enabled.find(mod => mod.page === '/');
const firstGenericModule = enabled.find(mod => !mod.page);
const defaultModule = homeModule ?? firstGenericModule;
const publicModules = enabled.map(({ id, name, page }) => ({ id, name, page }));

type Json = Record<string, unknown>;

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

/** 只有明确要求 SSE 的请求才流式返回，通配符不算。 */
function wantsEvents(req: http.IncomingMessage): boolean {
  return (req.headers.accept ?? '').split(',').some(type => {
    const [media, ...params] = type.split(';');
    return media.trim().toLowerCase() === 'text/event-stream' && !params.some(p => /^\s*q\s*=\s*0(?:\.0*)?\s*$/i.test(p));
  });
}

/** 出错时的状态码和提示，两种返回方式共用。 */
function failure(error: unknown, mod?: BusinessModule): { status: number; message: string } {
  const err = error instanceof Error ? error : new Error('请求失败');
  const message = err instanceof SyntaxError || 'path' in err ? '本地数据读写失败' : err.message;
  return { status: mod?.errorStatus?.(err) ?? 400, message };
}

/**
 * 流式返回一次对话。progress 和 delta 只用于展示，result 与 JSON 接口的正文逐字节相同，是唯一可信的结果。
 * 每次请求以一个 result 或 error 结尾。被停止时直接结束，浏览器断开后不再写入。
 */
async function streamReply(
  res: http.ServerResponse, live: Live, mod: BusinessModule, messages: unknown, id?: string,
): Promise<void> {
  const emit = (event: 'progress' | 'delta' | 'result' | 'error', data: unknown) => {
    if (!live.signal.aborted) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
  emit('progress', { stage: 'accepted' });
  try {
    emit('result', await mod.reply(messages, id, {
      ...live, progress: stage => emit('progress', { stage }), delta: text => emit('delta', { text }),
    }));
  } catch (error) {
    const { status, message } = failure(error, mod);
    if (!(error instanceof Error && error.name === 'AbortError')) emit('error', { error: message, status });
  }
  res.end();
}

function readBody(req: http.IncomingMessage): Promise<Json> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) reject(new Error('请求体过大'));
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw) as Json);
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const files = new Set(enabled.flatMap(mod => mod.assets ?? []));
if (firstGenericModule) {
  for (const file of ['/assistant.html', '/assistant.css', '/assistant.js', '/stream.js']) files.add(file);
}

function serveStatic(res: http.ServerResponse, pathname: string): void {
  if (pathname === '/' || pathname === '/index.html') {
    pathname = homeModule ? '/index.html' : '/assistant.html';
  }
  if (!files.has(pathname)) {
    res.writeHead(404).end('not found');
    return;
  }
  fs.readFile(path.join(PUBLIC_DIR, pathname), (error, data) => {
    if (error) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(pathname)] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    if (authorize && pathname.endsWith('.html')) {
      res.end(data.toString().replace('<!--web-logout-->',
        '<form method="post" action="/logout"><button type="submit" class="ghost">退出登录</button></form>'));
    } else {
      res.end(data);
    }
  });
}

let stopping = false;
const server = http.createServer(async (req, res) => {
  if (stopping) return json(res, 503, { error: '服务正在停止' });
  const url = URL.parse(req.url ?? '/', `http://${HOST}:${PORT}`);
  if (!url) return json(res, 400, { error: '请求地址无效' });
  let webSession: WebSession | undefined;
  if (authorize) {
    try {
      const authorized = await authorize(req, res, url.pathname);
      if (!authorized) return;
      webSession = authorized;
    } catch {
      return json(res, 500, { error: '登录校验失败，请稍后重试。' });
    }
  }

  if (!url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname);

  if (!authorize && req.method === 'POST') {
    // 只接受本页发来的请求，挡住其他站点借浏览器打本地服务
    const origin = req.headers.origin;
    if (origin && origin !== `http://${HOST}:${PORT}`) {
      return json(res, 403, { error: '非法来源' });
    }
  }

  const key = `${req.method} ${url.pathname}`;
  if (key === 'GET /api/modules') return json(res, 200, { modules: publicModules });

  let mod: BusinessModule | undefined;
  try {
    if (key === 'POST /api/agent') {
      const ids = url.searchParams.getAll('module');
      mod = ids.length ? modules.get(ids[0]) : defaultModule;
      if (!mod || ids.length > 1) return json(res, 404, { error: '模块不可用' });
      const gone = new AbortController();
      res.once('close', () => { if (!res.writableFinished) gone.abort(); });
      const body = await readBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.messages) ||
          Object.keys(body).some(key => key !== 'messages' && key !== 'choice')) throw new Error('请只提交对话消息。');
      const id = sessionId(req.headers[sessionHeader]);
      const { choice } = body;
      if (choice !== undefined && (!id || !mod.supportsChoice || typeof choice !== 'string' || !/^[\w:-]{1,64}$/.test(choice)))
        throw new Error('当前会话不支持该选项。');
      const live: Live = { signal: gone.signal, choice };
      if (mod.id === 'badminton' && webSession) live.webSession = webSession;
      if (mod.id === 'badminton' && req.headers['x-agent-scope'] !== undefined) {
        const scope = req.headers['x-agent-scope'];
        if (typeof scope !== 'string') throw new Error('请刷新后重新核对订场账号。');
        live.agentScope = scope;
      }
      if (wantsEvents(req)) return await streamReply(res, live, mod, body.messages, id);
      return json(res, 200, await mod.reply(body.messages, id, live));
    }

    mod = enabled.find(item => item.routes?.[key]);
    const handler = mod?.routes?.[key];
    if (!handler) return json(res, 404, { error: '没有这个接口' });
    const stopped = key === 'POST /api/agent/episodes' ? new AbortController() : undefined;
    if (stopped) res.once('close', () => { if (!res.writableFinished) stopped.abort(); });
    const body = req.method === 'POST' ? await readBody(req) : {};
    if (stopping) return json(res, 503, { error: '服务正在停止' });
    json(res, 200, await handler(body, url, mod?.id === 'badminton' ? webSession : undefined, stopped?.signal));
  } catch (error) {
    const { status, message } = failure(error, mod);
    json(res, status, { error: message });
  }
});

const runtimes = enabled.flatMap(mod => mod.prepare ? [mod.prepare()] : []);
function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const runtime of runtimes) runtime.stop();
  server.close(() => process.exit(0));
}

function release() {
  for (const runtime of runtimes) runtime.release();
}

function listenFailed(error: Error): never {
  release();
  throw error;
}

server.once('error', listenFailed);
server.once('listening', () => {
  server.off('error', listenFailed);
  for (const runtime of runtimes) runtime.start();
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  server.once('close', () => {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    if (!stopping) for (const runtime of runtimes) runtime.stop();
    release();
  });
  const address = server.address();
  console.log(`open http://${HOST}:${address && typeof address === 'object' ? address.port : PORT}`);
  console.log(authorize ? '网页登录已启用' : '未配置网页账号，仅限本机使用');
  console.log(`[运行版本] ${runtimeLabel(runtime)}`);
});
try {
  server.listen(PORT, HOST);
} catch (error) {
  release();
  throw error;
}
