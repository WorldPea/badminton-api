import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

const lifetime = 7 * 24 * 60 * 60;
const accountFile = path.resolve(import.meta.dirname, '../../data/web-account.local.json');

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function validName(name: unknown): name is string {
  return typeof name === 'string' && /^[^\s\p{C}]{1,64}$/u.test(name);
}

export async function setWebAccount(username: string, password: string) {
  if (!validName(username)) throw new Error('账号需要 1 至 64 个字符，不能包含空白或控制字符。');
  const length = [...password].length;
  if (length < 12 || length > 256 || !password.trim() || /[\r\n]/.test(password)) {
    throw new Error('请使用 12 至 256 个字符的独立网页密码。');
  }
  const salt = randomBytes(16);
  const hash = await derive(password, salt);
  const account = { username, salt: salt.toString('hex'), hash: hash.toString('hex') };
  fs.mkdirSync(path.dirname(accountFile), { recursive: true, mode: 0o700 });
  const tmp = accountFile + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(account) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, accountFile);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function loadAccount(required: boolean) {
  try {
    const { username, salt, hash } = JSON.parse(fs.readFileSync(accountFile, 'utf8'));
    if (validName(username) && typeof salt === 'string' && /^[a-f0-9]{32}$/.test(salt) &&
        typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) {
      return { username, salt: Buffer.from(salt, 'hex'), hash: Buffer.from(hash, 'hex') };
    }
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
  }
  throw new Error('网页账号缺失或配置无效，请用 npm run web-account 设置后重启。');
}

async function readForm(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') return;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 4096) {
      req.resume();
      return;
    }
    chunks.push(chunk);
  }
  const fields = new URLSearchParams(Buffer.concat(chunks).toString());
  if (fields.size !== 2 || !fields.has('username') || !fields.has('password')) return;
  return { username: fields.get('username')!, password: fields.get('password')! };
}

/** 只在网页服务启动时加载。指定 HTTPS 入口时必须有账号，代理需保留原始 Host。 */
export function webLogin(required: boolean, httpsOrigin?: string) {
  if (httpsOrigin !== undefined && (!httpsOrigin.startsWith('https://') || URL.parse(httpsOrigin)?.origin !== httpsOrigin)) {
    throw new Error('BADMINTON_WEB_ORIGIN 需要填写 HTTPS 来源，不带路径或末尾斜杠。');
  }
  const account = loadAccount(required || !!httpsOrigin);
  if (!account) return;
  const html = fs.readFileSync(new URL('../../public/login.html', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../../public/login.css', import.meta.url));
  const sessions = new Map<string, { origin: string; expires: number }>();
  let attempts: number[] = [];
  let checking = false;

  return async function authorize(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    const port = req.socket.localPort;
    const host = req.headers.host;
    const secure = httpsOrigin !== undefined && httpsOrigin === 'https://' + host;
    const local = host === '127.0.0.1:' + port || host === 'localhost:' + port;
    const origin = secure ? httpsOrigin : 'http://' + host;
    const read = req.method === 'GET' || req.method === 'HEAD';
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if ((!secure && !local) || (!read && req.headers.origin !== origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' }).end('{"error":"非法来源"}');
      return false;
    }

    const name = secure ? '__Host-badminton' : 'badminton_' + port;
    const token = req.headers.cookie?.split(';').map(part => part.trim())
      .find(part => part.startsWith(name + '='))?.slice(name.length + 1) ?? '';
    const session = sessions.get(token);
    const active = session?.origin === origin && session.expires > Date.now();
    const cookie = (value: string) => res.setHeader('Set-Cookie',
      `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${value ? lifetime : 0}${secure ? '; Secure' : ''}`);
    const redirect = (location: string) => res.writeHead(303, { Location: location }).end();
    const page = (status: number, message = '') => res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
      .end(html.replace('<!--login-error-->', message));

    if (read && pathname === '/login.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' }).end(css);
    } else if (read && pathname === '/login') {
      if (active) redirect('/');
      else page(200);
    } else if (req.method === 'POST' && pathname === '/login') {
      const fields = await readForm(req);
      if (!fields) {
        page(400, '请填写账号和密码。');
        return false;
      }
      // 只有一个共享账号。限制每分钟的失败次数，同时避免并发计算占满服务器内存。
      const now = Date.now();
      attempts = attempts.filter(at => at > now - 60_000);
      if (checking || attempts.length >= 5) {
        res.setHeader('Retry-After', checking ? 1 : Math.ceil((attempts[0] + 60_000 - now) / 1000));
        page(429, '登录尝试过多，请稍后再试。');
        return false;
      }
      checking = true;
      try {
        const hash = await derive(fields.password, account.salt);
        if (!timingSafeEqual(hash, account.hash) || fields.username !== account.username) {
          attempts.push(now);
          page(401, '账号或密码不正确。');
          return false;
        }
      } finally {
        checking = false;
      }
      attempts = [];
      if (active) sessions.delete(token);
      if (sessions.size >= 100) sessions.delete(sessions.keys().next().value!);
      const id = randomBytes(32).toString('base64url');
      sessions.set(id, { origin, expires: Date.now() + lifetime * 1000 });
      cookie(id);
      redirect('/');
    } else if (req.method === 'POST' && pathname === '/logout') {
      if (active) sessions.delete(token);
      cookie('');
      redirect('/login');
    } else if (active) {
      return true;
    } else if (pathname.startsWith('/api/')) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'X-Badminton-Login': 'required' })
        .end('{"error":"请重新登录订场助手。"}');
    } else {
      redirect('/login');
    }
    return false;
  };
}
