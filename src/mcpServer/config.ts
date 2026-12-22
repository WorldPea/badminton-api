import fs from 'node:fs';
import { registry } from './tools.ts';

const file = new URL('../../mcpServer.local.json', import.meta.url);
const placeholder = 'replace-with-a-random-32-byte-token';
const fields = ['enabled', 'port', 'bearerToken', 'tools'];

export type ServerConfig = { port: number; bearerToken: string; tools: string[] };

export function loadServerConfig(): ServerConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const { enabled, port = 8792, bearerToken, tools } = raw;
    if (enabled !== true || Object.keys(raw).some(k => !fields.includes(k)) ||
        !Number.isInteger(port) || port < 1 || port > 65535 || port === 8790 || port === 8791 ||
        typeof bearerToken !== 'string' || !/^[\x21-\x7e]{32,256}$/.test(bearerToken) || bearerToken === placeholder ||
        !Array.isArray(tools) || !tools.length || new Set(tools).size !== tools.length ||
        tools.some(name => !registry.names('read').includes(name))) throw new Error();
    return { port, bearerToken, tools };
  } catch {
    throw new Error('只读 MCP 服务未启用或配置无效。');
  }
}
