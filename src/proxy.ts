import { execFileSync } from 'node:child_process';

/** 系统代理的读写：抓 token 需要把流量临时切到 Proxyman，抓完必须原样还原 */

export type ProxyEntry = { enabled: boolean; server: string; port: number };

export type ProxyState = {
  service: string;
  web: ProxyEntry;
  secure: ProxyEntry;
  socks: ProxyEntry;
};

type Kind = 'web' | 'secure' | 'socks';

const COMMAND: Record<Kind, { get: string; set: string; state: string }> = {
  web: { get: '-getwebproxy', set: '-setwebproxy', state: '-setwebproxystate' },
  secure: { get: '-getsecurewebproxy', set: '-setsecurewebproxy', state: '-setsecurewebproxystate' },
  socks: { get: '-getsocksfirewallproxy', set: '-setsocksfirewallproxy', state: '-setsocksfirewallproxystate' },
};

function run(command: string, args: string[]): string {
  return execFileSync(command, args, { encoding: 'utf8' }).trim();
}

/** 默认路由所在网卡对应的网络服务名（Wi-Fi / USB 10/100/1000 LAN …） */
export function primaryService(): string {
  try {
    const device = /interface:\s*(\S+)/.exec(run('route', ['-n', 'get', 'default']))?.[1];
    const order = run('networksetup', ['-listnetworkserviceorder']);
    const re = /\(\d+\)\s+(.+)\n\(Hardware Port: [^,]+, Device: ([^)]+)\)/g;
    for (const match of order.matchAll(re)) {
      if (match[2] === device) return match[1];
    }
  } catch {
    /* 落到默认值 */
  }
  return 'Wi-Fi';
}

function readEntry(service: string, kind: Kind): ProxyEntry {
  const out = run('networksetup', [COMMAND[kind].get, service]);
  return {
    enabled: /Enabled:\s*Yes/.test(out),
    server: /Server:\s*(\S+)/.exec(out)?.[1] ?? '',
    port: Number(/Port:\s*(\d+)/.exec(out)?.[1] ?? 0),
  };
}

export function readProxyState(service = primaryService()): ProxyState {
  return {
    service,
    web: readEntry(service, 'web'),
    secure: readEntry(service, 'secure'),
    socks: readEntry(service, 'socks'),
  };
}

export function restoreProxyState(state: ProxyState): void {
  for (const kind of ['web', 'secure', 'socks'] as Kind[]) {
    const entry = state[kind];
    if (entry.enabled && entry.server) {
      run('networksetup', [COMMAND[kind].set, state.service, entry.server, String(entry.port)]);
      run('networksetup', [COMMAND[kind].state, state.service, 'on']);
    } else {
      run('networksetup', [COMMAND[kind].state, state.service, 'off']);
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type ProxySwitch = { previous: ProxyState; port: number; already: boolean };

/** Proxyman 默认监听端口 */
const PROXYMAN_PORT = 9090;

function isProxyman(entry: ProxyEntry): boolean {
  return entry.enabled && entry.port === PROXYMAN_PORT && /^(127\.0\.0\.1|localhost)$/.test(entry.server);
}

/** 切到 Proxyman，等它真正生效（Proxyman 是异步改的）；本来就指向 Proxyman 时什么都不做 */
export async function switchToProxyman(timeoutMs = 5000): Promise<ProxySwitch> {
  const previous = readProxyState();
  if (isProxyman(previous.web) && isProxyman(previous.secure)) {
    return { previous, port: PROXYMAN_PORT, already: true };
  }
  execFileSync('proxyman-cli', ['proxy', 'on'], { stdio: 'pipe' });

  const deadline = Date.now() + timeoutMs;
  let port = 0;
  while (Date.now() < deadline) {
    await sleep(400);
    port = readProxyState(previous.service).web.port;
    if (port && port !== previous.web.port) break;
  }
  if (!port || port === previous.web.port) {
    restoreProxyState(previous);
    throw new Error('切到 Proxyman 失败（系统代理没变），已尝试还原');
  }
  return { previous, port, already: false };
}

/** 把 "host:port" 展开成 HTTP/HTTPS/SOCKS 三项都指向它的代理状态 */
export function proxyStateAt(service: string, hostPort: string): ProxyState {
  const match = /^(.+):(\d+)$/.exec(hostPort.trim());
  if (!match) throw new Error(`restoreProxy 格式应为 host:port，比如 127.0.0.1:7890，实际是 ${hostPort}`);
  const entry = { enabled: true, server: match[1], port: Number(match[2]) };
  return { service, web: entry, secure: { ...entry }, socks: { ...entry } };
}

export function formatProxyState(state: ProxyState): string {
  const one = (e: ProxyEntry) => (e.enabled ? `${e.server}:${e.port}` : '关');
  return `${state.service}：HTTP ${one(state.web)}｜HTTPS ${one(state.secure)}｜SOCKS ${one(state.socks)}`;
}
