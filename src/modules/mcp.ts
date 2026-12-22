import { loadAgentSettings, runAgent, ToolRegistry, type AgentSession, type FunctionTool, type ToolSpec } from '../core/index.ts';
import { history } from '../core/loop.ts';
import { connectMcp } from '../mcp/client.ts';
import { askTool, loadMcpConfig } from '../mcp/config.ts';
import { selectTools } from '../mcp/schema.ts';
import type { BusinessModule } from '../modules.ts';

type Reply = { action: 'text'; text: string };

/** 握手和列出工具的总期限。工具调用使用通用核心的请求期限。 */
const connectMs = 10_000;

/** 工具清单来自本次握手，每次请求单独注册。结果直接交给页面并结束循环，不作为 feedback 回传模型。 */
function session(tools: FunctionTool[], callTool: Awaited<ReturnType<typeof connectMcp>>['callTool']): AgentSession<Reply> {
  const list = tools.map(tool => '- ' + tool.function.description).join('\n');
  const registry = new ToolRegistry<void, { reply: Reply }>('mcp', [
    ...tools.map(({ function: tool }): ToolSpec<void, { reply: Reply }> => ({
      ...tool, level: 'read',
      run: async ({ name, args }, _context, signal) =>
        ({ reply: { action: 'text', text: `外部工具「${name}」返回：\n` + await callTool(name, args, signal) } }),
    })),
    {
      name: askTool, level: 'read', description: '需求不清、缺少条件或没有合适的查询时，请用户补充。',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      run: () => ({ reply: { action: 'text', text: '目前可以查询：\n' + list + '\n\n请说明要查什么，并给出具体条件。' } }),
    },
  ], '查询条件不完整或不符合要求，请补充后再试。本次没有调用外部工具。');
  return {
    instructions: `你是只读查询助手。按用户最新的需求选一个查询工具，只填用户明确给出的条件。需求不清、缺少条件、没有合适的工具或要求其他操作时调用 ${askTool}。不要编造条件。`,
    ...registry.session(),
  };
}

export function createMcpModule(): BusinessModule {
  return {
    id: 'mcp',
    name: 'MCP 助手',
    async reply(raw, _sessionId, live) {
      // 其他客户端可能带回上轮结果，不能让它进入模型。
      const local = Array.isArray(raw) ? raw.map(m =>
        m?.role === 'assistant' ? { role: 'assistant', content: '上轮回复仅在本地展示。' } : m) : raw;
      // 对话和配置都合格后才联网。
      const messages = history(local);
      const settings = loadAgentSettings('mcp');
      const config = loadMcpConfig();
      const signal = live?.signal;
      const timeout = AbortSignal.timeout(connectMs);
      const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let client: Awaited<ReturnType<typeof connectMcp>> | undefined;
      try {
        deadline.throwIfAborted();
        client = await connectMcp(config, deadline);
        const tools = selectTools(config.allowedTools, await client.listTools(deadline));
        if (!tools.length) throw new Error('没有符合要求的只读工具，请联系管理员检查白名单。');
        return await runAgent(settings, messages, session(tools, client.callTool), { signal });
      } catch (error) {
        signal?.throwIfAborted();
        throw error;
      } finally {
        await client?.close();
      }
    },
  };
}
