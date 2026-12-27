import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { redact } from './diagnostics.ts';
import type { TraceEvent, TraceSink, TraceStep } from './types.ts';

const directory = new URL('../../data/agent-traces/', import.meta.url);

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
        const event: TraceEvent = step.type === 'request' ? { ...base, type: step.type, rounds: step.rounds }
          : step.type === 'tool' ? { ...base, type: step.type, round: step.round, tool: tool ?? 'unknown' }
          : { ...base, type: step.type, round: step.round, tool, usage };
        const pending = sink(event);
        Promise.resolve(pending).catch(() => {});
      } catch {}
    };
  };
}

// 逐条写入以保持顺序。磁盘变慢时最多占用一个文件操作，不影响正在处理的请求。
let queue: Promise<unknown> = Promise.resolve();

function writeLocal(event: TraceEvent) {
  const line = JSON.stringify(event) + '\n';
  const file = new URL(event.at.slice(0, 10) + '.jsonl', directory);
  queue = queue.then(async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await appendFile(file, line, { mode: 0o600 });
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
