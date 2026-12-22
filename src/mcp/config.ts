import fs from 'node:fs';

export type AllowedTool = { name: string; description: string };
export type McpConfig = { url: URL; bearerToken?: string; allowedTools: AllowedTool[] };

/** 模块自己的追问工具，远端工具不能占用这个名称。 */
export const askTool = 'askUser';

const file = new URL('../../mcp.local.json', import.meta.url);
const invalid = '外部工具未配置或配置有误，请联系管理员。';

function onlyKeys(raw: any, keys: string[]) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !keys.includes(k))) throw new Error(invalid);
  return raw;
}

export function mcpConfig(raw: unknown): McpConfig {
  const { url: address, bearerToken, allowedTools } = onlyKeys(raw, ['url', 'bearerToken', 'allowedTools']);
  if (typeof address !== 'string' || !URL.canParse(address)) throw new Error(invalid);
  const url = new URL(address);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) throw new Error(invalid);
  if (bearerToken !== undefined && (typeof bearerToken !== 'string' || !/^[\x21-\x7e]+$/.test(bearerToken))) throw new Error(invalid);
  if (!Array.isArray(allowedTools) || !allowedTools.length || allowedTools.length > 20) throw new Error(invalid);
  const names = new Set([askTool]);
  const tools = allowedTools.map(item => {
    const { name, description } = onlyKeys(item, ['name', 'description']);
    // 名称会原样作为模型的函数名，因此比 MCP 少支持点号，长度也以 64 为限。
    if (typeof name !== 'string' || !/^[\w-]{1,64}$/.test(name) || names.has(name) ||
        typeof description !== 'string' || !description.trim() || description.length > 200) throw new Error(invalid);
    names.add(name);
    return { name, description: description.trim() };
  });
  return { url, bearerToken, allowedTools: tools };
}

/** 每次请求时读取。任何错误都不带出文件路径和内容。 */
export function loadMcpConfig(): McpConfig {
  try {
    return mcpConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    throw new Error(invalid);
  }
}
