import fs from 'node:fs';
import { setKnownModuleIds } from './core/models.ts';
import type { WebSession } from './core/webLogin.ts';

export type { WebSession };

type Json = Record<string, unknown>;
/** 展示给用户的处理阶段，只有固定名称，不含参数和内部信息。 */
export type Stage = 'accepted' | 'model' | 'inventory' | 'quote';
/** 一次请求的实时能力。模块可以全部忽略，此时页面只收到开始和最终结果。 */
export type Live = {
  /** 浏览器断开时触发。之后不应再发起查询，也不应写入会话。 */
  signal: AbortSignal;
  /** 仅供支持点选的会话核对本轮选项，不属于模型消息。 */
  choice?: string;
  /** 页面打开时的订场范围，只用于拒绝换号、换馆前发出的过期请求。 */
  agentScope?: string;
  webSession?: WebSession;
  /** 以下两项只在浏览器接受流式回复时提供。 */
  progress?: (stage: Stage) => void;
  /** 只能传入已经通过安全检查的文字。最终仍以 reply() 的返回值为准。 */
  delta?: (text: string) => void;
};
export type Route = (body: Json, url: URL, webSession?: WebSession, signal?: AbortSignal) => Promise<unknown>;

/** 只将 id、name 和可选的专用页面路径公开给浏览器。 */
export type BusinessModule = {
  id: string;
  name: string;
  supportsChoice?: boolean;
  page?: string;
  /** 专用页面允许对浏览器公开的资源路径，省略时使用通用聊天页。 */
  assets?: readonly string[];
  /** 启动前独占资源，监听成功后才恢复后台工作。 */
  prepare?: () => { start(): void; stop(): void; release(): void };
  /** sessionId 已校验格式，旧客户端不提供。模块可以忽略，需要时用自己的 SessionStore 隔离。 */
  reply: (messages: unknown, sessionId?: string, live?: Live) => Promise<unknown>;
  routes?: Record<string, Route>;
  errorStatus?: (error: Error) => number;
};

// 配置只能选择已注册的模块。禁用的模块不执行 import，也不创建后台任务。
const factories: Record<string, () => Promise<BusinessModule>> = {
  badminton: async () => (await import('./modules/badminton/index.ts')).createBadmintonModule(),
  knowledge: async () => (await import('./modules/knowledge.ts')).createKnowledgeModule(),
  mcp: async () => (await import('./modules/mcp.ts')).createMcpModule(),
};

export function enabledModules(file = new URL('../modules.local.json', import.meta.url)): string[] {
  if (!fs.existsSync(file)) return ['badminton'];
  let flags: unknown;
  try {
    flags = JSON.parse(fs.readFileSync(file, 'utf8'))?.modules;
  } catch {
    throw new Error('无法读取 modules.local.json，请检查文件权限和 JSON 格式。');
  }
  if (!flags || typeof flags !== 'object' || Array.isArray(flags)) throw new Error('modules 必须是模块开关对象。');
  const enabled: string[] = [];
  for (const [id, on] of Object.entries(flags)) {
    if (!Object.hasOwn(factories, id) || typeof on !== 'boolean') throw new Error('模块名或开关无效。');
    if (on) enabled.push(id);
  }
  if (!enabled.length) throw new Error('请至少启用一个业务模块。');
  return enabled;
}

export async function loadModules(): Promise<Map<string, BusinessModule>> {
  const ids = enabledModules();
  setKnownModuleIds(Object.keys(factories));
  if (!ids.includes('badminton') && fs.existsSync(new URL('../data/tasks.json', import.meta.url))) {
    console.warn('订场模块已停用，本进程不会恢复或执行原有预约任务。请核对停用前的任务安排。');
  }
  const modules = new Map<string, BusinessModule>();
  for (const id of ids) {
    const mod = await factories[id]();
    if (mod.id !== id) throw new Error('模块标识与注册信息不符。');
    modules.set(id, mod);
  }
  return modules;
}
