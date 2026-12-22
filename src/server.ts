import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sessionHeader, sessionId } from './core/session.ts';
import { loadModules, type BusinessModule } from './modules.ts';

delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(root, 'public');

const PORT = Number(process.argv[process.argv.indexOf('--port') + 1]) || 8790;
const HOST = '127.0.0.1';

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
  for (const file of ['/assistant.html', '/assistant.css', '/assistant.js']) files.add(file);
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
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);

  if (!url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname);

  if (req.method === 'POST') {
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
      const body = await readBody(req);
      if (!body || !Array.isArray(body.messages) || Object.keys(body).length !== 1) throw new Error('请只提交对话消息。');
      return json(res, 200, await mod.reply(body.messages, sessionId(req.headers[sessionHeader])));
    }

    mod = enabled.find(item => item.routes?.[key]);
    const handler = mod?.routes?.[key];
    if (!handler) return json(res, 404, { error: '没有这个接口' });
    const body = req.method === 'POST' ? await readBody(req) : {};
    json(res, 200, await handler(body, url));
  } catch (error) {
    const err = error instanceof Error ? error : new Error('请求失败');
    const status = mod?.errorStatus?.(err) ?? 400;
    const message = err instanceof SyntaxError || 'path' in err ? '本地数据读写失败' : err.message;
    json(res, status, { error: message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`open http://${HOST}:${PORT}`);
});
