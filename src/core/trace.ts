import { randomUUID } from 'node:crypto';
import { appendFile, lstat, mkdir, readdir, unlink } from 'node:fs/promises';
import { redact } from './diagnostics.ts';
import type { TraceEvent, TraceReason, TraceSink, TraceStep } from './types.ts';

const directory = new URL('../../data/agent-traces/', import.meta.url);
export const TRACE_RETENTION_DAYS = 30;
export const TRACE_REASONS: readonly TraceReason[] = [
  'network', 'http_status', 'invalid_body',
  'empty_choice', 'mixed_content', 'multi_tool', 'invalid_call', 'unlisted_tool', 'extra_arg', 'duplicate_id', 'invalid_text',
];
const REASON_SET = new Set<string>(TRACE_REASONS);

/** 每次请求调用一次，生成关联 ID。返回的函数开始计时，再次调用其返回值即记录一个事件。 */
export function startTrace(sink?: TraceSink) {
  if (!sink) return () => (_step: TraceStep) => {};
  const requestId = randomUUID();
  return () => {
    const started = performance.now();
    return (step: TraceStep) => {
      // 追踪失败不能改变助手的结果，也不能产生未处理的 Promise 拒绝。
      try {
        const ms = Math.round(performance.now() - started);
        const base = { requestId, at: new Date().toISOString(), ms, outcome: step.outcome };
        const tool = step.type !== 'request' && step.tool
          ? (/^[A-Za-z0-9_.:/-]{1,128}$/.test(step.tool) && redact(step.tool) === step.tool ? step.tool : 'unknown')
          : undefined;
        const usage = step.type === 'model' && step.usage
          ? { inputTokens: step.usage.inputTokens, outputTokens: step.usage.outputTokens } : undefined;
        const status = step.type === 'model' && typeof step.status === 'number' &&
          Number.isInteger(step.status) && step.status >= 100 && step.status <= 599 ? step.status : undefined;
        const reason = step.type === 'model' && typeof step.reason === 'string' && REASON_SET.has(step.reason)
          ? (step.reason as TraceReason) : undefined;
        const event: TraceEvent = step.type === 'request' ? { ...base, type: step.type, rounds: step.rounds }
          : step.type === 'tool' ? { ...base, type: step.type, round: step.round, tool: tool ?? 'unknown' }
          : {
              ...base, type: step.type, round: step.round,
              ...(tool !== undefined ? { tool } : {}),
              ...(usage !== undefined ? { usage } : {}),
              ...(status !== undefined ? { status } : {}),
              ...(reason !== undefined ? { reason } : {}),
            };
        const pending = sink(event);
        Promise.resolve(pending).catch(() => {});
      } catch {}
    };
  };
}

/** 清理超过保留天数的合法 YYYY-MM-DD.jsonl 普通追踪文件，忽略链接和其他文件。 */
export async function pruneExpiredTraces(dir: URL | string = directory, currentDay: string, retentionDays = TRACE_RETENTION_DAYS) {
  const cutoffMs = Date.parse(`${currentDay}T00:00:00Z`) - retentionDays * 86_400_000;
  if (!Number.isFinite(cutoffMs)) return;
  try {
    const dirStat = await lstat(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(entry.name);
      if (!m) continue;
      const fileMs = Date.parse(`${m[1]}T00:00:00Z`);
      if (Number.isFinite(fileMs) && fileMs < cutoffMs) {
        const target = typeof dir === 'string' ? `${dir.replace(/\/+$/, '')}/${entry.name}` : new URL(entry.name, dir);
        await unlink(target).catch(() => {});
      }
    }
  } catch {}
}

// 逐条写入以保持顺序。磁盘变慢时最多占用一个文件操作，不影响正在处理的请求。
let queue: Promise<unknown> = Promise.resolve();
let lastCleanedDay = '';

function writeLocal(event: TraceEvent) {
  const day = event.at.slice(0, 10);
  const line = JSON.stringify(event) + '\n';
  const file = new URL(day + '.jsonl', directory);
  queue = queue.then(async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await appendFile(file, line, { mode: 0o600 });
    if (day !== lastCleanedDay) {
      lastCleanedDay = day;
      await pruneExpiredTraces(directory, day);
    }
  }).catch(() => {});
}

/**
 * 本机追踪默认关闭，只有 AGENT_TRACE=1 时写入 data/agent-traces/。
 * node --test 会设置 NODE_TEST_CONTEXT，此时也不写，避免模拟请求混入本机记录。
 */
export function localTrace(): TraceSink | undefined {
  const { AGENT_TRACE, NODE_TEST_CONTEXT } = process.env;
  return AGENT_TRACE === '1' && !NODE_TEST_CONTEXT ? writeLocal : undefined;
}
