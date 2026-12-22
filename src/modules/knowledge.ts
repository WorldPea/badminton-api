import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineWorkflow, loadAgentSettings, runAgent, ToolRegistry, type ToolParameters } from '../core/index.ts';
import type { BusinessModule } from '../modules.ts';

type Reply = { action: 'text'; text: string };
type Tool = 'searchNotes' | 'ask';

const directory = fileURLToPath(new URL('../../notes.local', import.meta.url));
const maxKiB = 256;
const maxTermLength = 80;
const empty = `暂无可读笔记。请在项目根目录的 notes.local/ 下直接放入 UTF-8 编码的 .md 文件，每篇不超过 ${maxKiB} KiB。`;
const question = `请提供一个不超过 ${maxTermLength} 字的关键词，例如“向量检索”。请勿输入文件路径。`;

async function readNote(name: string) {
  const file = await open(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxKiB * 1024) return '';
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.readFile());
    return text.replace(/\s+/g, ' ').trim();
  } finally {
    await file.close();
  }
}

async function searchNotes(term: string, signal: AbortSignal) {
  let entries;
  try {
    // 目录本身也不能是链接。文件路径只由目录枚举结果构造。
    if (!(await lstat(directory)).isDirectory()) return empty;
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return empty;
  }

  const keyword = term.toLowerCase();
  const hits: string[] = [];
  let hasNotes = false;
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (signal.aborted) break;
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const text = await readNote(entry.name).catch(() => '');
    if (!text) continue;
    hasNotes = true;
    const title = entry.name.slice(0, -3).replace(/\s+/g, ' ');
    const at = text.toLowerCase().indexOf(keyword);
    if (at < 0 && !title.toLowerCase().includes(keyword)) continue;
    const start = Math.max(0, at - 30);
    const excerpt = (start ? '…' : '') + text.slice(start, start + 120) + (text.length > start + 120 ? '…' : '');
    hits.push('《' + title.slice(0, 60) + '》' + excerpt);
    if (hits.length === 5) break;
  }
  if (!hasNotes) return empty;
  return hits.join('\n\n') || '没有找到匹配的笔记，请换个关键词试试。';
}

const instructions = '你是只读笔记助手。提取用户给出的一个检索关键词，调用 searchNotes。没有明确关键词或要求其他操作时调用 ask。不要传路径或输出正文。';

const answer = (text: string): { reply: Reply } => ({ reply: { action: 'text', text } });
const parameters = (properties: ToolParameters['properties'], required: string[] = []): ToolParameters =>
  ({ type: 'object', properties, required, additionalProperties: false });

const tools = new ToolRegistry<void, { reply: Reply }, Tool>('knowledge', [
  {
    name: 'searchNotes', level: 'read', description: '按关键词搜索本地笔记的标题和正文。',
    parameters: parameters({ term: { type: 'string', maxLength: maxTermLength } }, ['term']),
    async run({ args }, _context, signal) {
      const term = String(args.term).trim();
      return answer(term && term.length <= maxTermLength && !/[\\/\p{Cc}]/u.test(term) ? await searchNotes(term, signal) : question);
    },
    invalid: () => answer(question),
  },
  {
    name: 'ask', level: 'read', description: '请用户提供搜索关键词。',
    parameters: parameters({}), run: () => answer(question),
  },
]);

/** 查一次就结束，只有一步。以后需要先搜索再展开时在这里增加步骤。 */
const workflow = defineWorkflow<void, 'search', Tool>({ start: 'search', steps: { search: { tools: ['searchNotes', 'ask'] } } });

export function createKnowledgeModule(): BusinessModule {
  return {
    id: 'knowledge',
    name: '笔记助手',
    async reply(raw, _sessionId, live) {
      // 即使其他客户端带回上轮助手回复，也不向模型发送笔记摘要。
      const messages = Array.isArray(raw) ? raw.map(m =>
        m?.role === 'assistant' && typeof m.content === 'string' && m.content.trim()
          ? { role: 'assistant', content: '上轮回复仅在本地展示。' } : m) : raw;
      return runAgent<Reply, Tool>(loadAgentSettings('knowledge'), messages,
        { instructions, ...tools.session(undefined, () => workflow.tools()) }, { signal: live?.signal });
    },
  };
}
