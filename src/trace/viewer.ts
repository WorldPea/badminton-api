import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  InvalidTraceDateError,
  listTraceDates,
  readTraceDay,
  type TraceReadOptions,
} from './reader.ts';

export const DEFAULT_VIEWER_PORT = 8791;
const HOST = '127.0.0.1';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const PAGE_DIR = path.join(currentDir, 'page');
export const DEFAULT_TRACE_DIR = path.resolve(currentDir, '../../data/agent-traces');

const STATIC_ASSETS: Record<string, { file: string; contentType: string }> = {
  '/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/style.css': { file: 'style.css', contentType: 'text/css; charset=utf-8' },
  '/theme.js': { file: 'theme.js', contentType: 'text/javascript; charset=utf-8' },
  '/app.js': { file: 'app.js', contentType: 'text/javascript; charset=utf-8' },
};

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function securityHeaders(contentType: string, extra?: Record<string, string>): Record<string, string> {
  return {
    'Content-Type': contentType,
    'Content-Security-Policy': CSP,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    ...extra,
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extra?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, securityHeaders('application/json; charset=utf-8', extra));
  res.end(payload);
}

/** 校验 Host 头，仅放行指向本机回环地址且端口一致的请求，防 DNS 重绑定。 */
export function isAllowedHost(hostHeader: string | undefined, boundPort: number): boolean {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  if (normalized === `127.0.0.1:${boundPort}` || normalized === `localhost:${boundPort}`) {
    return true;
  }
  if (boundPort === 80 && (normalized === '127.0.0.1' || normalized === 'localhost')) {
    return true;
  }
  return false;
}

/** 若请求携带 Origin 头，仅放行本服务同源。 */
export function isAllowedOrigin(originHeader: string | undefined, boundPort: number): boolean {
  if (originHeader === undefined) return true;
  const normalized = originHeader.trim().toLowerCase();
  if (normalized === `http://127.0.0.1:${boundPort}` || normalized === `http://localhost:${boundPort}`) {
    return true;
  }
  if (boundPort === 80 && (normalized === 'http://127.0.0.1' || normalized === 'http://localhost')) {
    return true;
  }
  return false;
}

export type ViewerArgs = {
  port: number;
  dir: string;
};

export function parseViewerArgs(argv: readonly string[]): ViewerArgs {
  let port = DEFAULT_VIEWER_PORT;
  let dir = DEFAULT_TRACE_DIR;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' || arg.startsWith('--port=')) {
      const raw = arg === '--port' ? argv[++i] : arg.slice('--port='.length);
      if (raw === undefined || !/^\d+$/.test(raw)) {
        throw new Error('无效的 --port 参数，应为 0–65535 的整数');
      }
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error('无效的 --port 参数，应为 0–65535 的整数');
      }
      port = parsed;
    } else if (arg === '--dir' || arg.startsWith('--dir=')) {
      const raw = arg === '--dir' ? argv[++i] : arg.slice('--dir='.length);
      if (!raw) {
        throw new Error('无效的 --dir 参数，请提供追踪目录路径');
      }
      dir = path.resolve(raw);
    } else {
      throw new Error(`不支持的参数：${arg}`);
    }
  }

  return { port, dir };
}

export type ViewerServerOptions = {
  dir?: string;
  readOptions?: TraceReadOptions;
};

export function createTraceViewerServer(options: ViewerServerOptions = {}): http.Server {
  const dir = path.resolve(options.dir ?? DEFAULT_TRACE_DIR);
  const readOptions = options.readOptions;

  const server = http.createServer(async (req, res) => {
    const addr = server.address();
    const boundPort = addr && typeof addr === 'object' ? addr.port : DEFAULT_VIEWER_PORT;

    if (!isAllowedHost(req.headers.host, boundPort) || !isAllowedOrigin(req.headers.origin, boundPort)) {
      return sendJson(res, 403, { error: '禁止访问' });
    }

    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: '仅支持 GET 请求' }, { Allow: 'GET' });
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${HOST}:${boundPort}`);
    } catch {
      return sendJson(res, 400, { error: '请求地址无效' });
    }

    if (url.pathname === '/api/dates') {
      try {
        const dates = await listTraceDates(dir);
        return sendJson(res, 200, { dates });
      } catch {
        return sendJson(res, 500, { error: '读取追踪日期列表失败' });
      }
    }

    if (url.pathname === '/api/day') {
      const dateParams = url.searchParams.getAll('date');
      if (dateParams.length !== 1 || !dateParams[0]) {
        return sendJson(res, 400, { error: '日期格式无效，应为 YYYY-MM-DD' });
      }
      try {
        const report = await readTraceDay(dir, dateParams[0], readOptions);
        if (!report.exists) {
          return sendJson(res, 404, { error: '未找到该日期的追踪记录' });
        }
        return sendJson(res, 200, report);
      } catch (error) {
        if (error instanceof InvalidTraceDateError) {
          return sendJson(res, 400, { error: error.message });
        }
        return sendJson(res, 500, { error: '读取追踪数据失败' });
      }
    }

    const asset = Object.hasOwn(STATIC_ASSETS, url.pathname) ? STATIC_ASSETS[url.pathname] : undefined;
    if (!asset) {
      return sendJson(res, 404, { error: '页面或接口不存在' });
    }

    try {
      const data = await fs.promises.readFile(path.join(PAGE_DIR, asset.file));
      res.writeHead(200, securityHeaders(asset.contentType));
      res.end(data);
    } catch {
      sendJson(res, 500, { error: '静态资源读取失败' });
    }
  });

  return server;
}

export function startTraceViewer(options: ViewerServerOptions & { port?: number } = {}): Promise<{ server: http.Server; port: number }> {
  const port = options.port ?? DEFAULT_VIEWER_PORT;
  const server = createTraceViewerServer(options);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      server.off('error', reject);
      const addr = server.address();
      const boundPort = addr && typeof addr === 'object' ? addr.port : port;
      resolve({ server, port: boundPort });
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { port, dir } = parseViewerArgs(process.argv.slice(2));
    const { port: boundPort } = await startTraceViewer({ port, dir });
    console.log(`open http://${HOST}:${boundPort}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : '启动失败';
    console.error(message);
    process.exitCode = 1;
  }
}
