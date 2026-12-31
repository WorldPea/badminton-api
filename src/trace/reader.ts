import fs from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { TRACE_REASONS } from '../core/trace.ts';
import type { TraceEvent, TraceOutcome, TraceReason, TraceUsage } from '../core/types.ts';

export const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_LINE_BYTES = 16 * 1024;

export const TRACE_OUTCOMES: readonly TraceOutcome[] = [
  'ok',
  'invalid_input',
  'unavailable',
  'bad_reply',
  'timeout',
  'tool_error',
  'limit',
  'error',
  'aborted',
];

const OUTCOME_SET = new Set<string>(TRACE_OUTCOMES);
const REASON_SET = new Set<string>(TRACE_REASONS);
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TOOL_RE = /^[A-Za-z0-9_.:/-]{1,128}$/;
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export class InvalidTraceDateError extends Error {
  constructor() {
    super('日期格式无效，应为 YYYY-MM-DD');
    this.name = 'InvalidTraceDateError';
  }
}

export type TraceReadOptions = {
  maxFileBytes?: number;
  maxLineBytes?: number;
};

export type TraceTokenSummary = {
  modelCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  inputReported: number;
  inputMissing: number;
  outputReported: number;
  outputMissing: number;
};

export type TraceToolStat = {
  tool: string;
  count: number;
  okCount: number;
  errorCount: number;
  avgMs: number;
  p95Ms: number;
  maxMs: number;
};

export type TraceRequestStep =
  | { type: 'model'; round: number; at: string; ms: number; outcome: TraceOutcome; tool?: string; usage?: TraceUsage; status?: number; reason?: TraceReason }
  | { type: 'tool'; round: number; at: string; ms: number; outcome: TraceOutcome; tool: string };

export type TraceRequestSummary = {
  requestId: string;
  at: string;
  startedAt: string;
  ms: number | null;
  rounds: number;
  outcome: TraceOutcome | null;
  completed: boolean;
  tools: string[];
  usage: TraceTokenSummary;
  steps: TraceRequestStep[];
};

export type TraceDaySummary = {
  requests: number;
  completedRequests: number;
  incompleteRequests: number;
  okRequests: number;
  okRate: number | null;
  avgMs: number | null;
  p95Ms: number | null;
  modelCalls: number;
  toolCalls: number;
  outcomes: Partial<Record<TraceOutcome, number>>;
  tokens: TraceTokenSummary;
};

export type TraceFileStats = {
  totalLines: number;
  validEvents: number;
  corruptLines: number;
  incompleteTail: boolean;
  truncated: boolean;
};

export type TraceDayReport = {
  date: string;
  exists: boolean;
  summary: TraceDaySummary;
  tools: TraceToolStat[];
  requests: TraceRequestSummary[];
  stats: TraceFileStats;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** 校验 YYYY-MM-DD 日期格式与真实日历日期，防路径穿越。 */
export function isValidTraceDate(value: string): boolean {
  const match = DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function parseUsage(raw: unknown): TraceUsage | undefined | null {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) return null;
  const usage: TraceUsage = {};
  if (Object.hasOwn(raw, 'inputTokens') && raw.inputTokens !== undefined) {
    if (!isNonNegativeInt(raw.inputTokens)) return null;
    usage.inputTokens = raw.inputTokens;
  }
  if (Object.hasOwn(raw, 'outputTokens') && raw.outputTokens !== undefined) {
    if (!isNonNegativeInt(raw.outputTokens)) return null;
    usage.outputTokens = raw.outputTokens;
  }
  return usage.inputTokens !== undefined || usage.outputTokens !== undefined ? usage : undefined;
}

/**
 * 逐行解析并按白名单构造 TraceEvent；所有未知字段一律丢弃，不原样透传。
 * 任一必需字段缺失或类型不合法时返回 null。
 */
export function parseTraceLine(line: string): TraceEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  const requestId = Object.hasOwn(parsed, 'requestId') ? parsed.requestId : undefined;
  const at = Object.hasOwn(parsed, 'at') ? parsed.at : undefined;
  const ms = Object.hasOwn(parsed, 'ms') ? parsed.ms : undefined;
  const type = Object.hasOwn(parsed, 'type') ? parsed.type : undefined;
  const outcome = Object.hasOwn(parsed, 'outcome') ? parsed.outcome : undefined;

  if (typeof requestId !== 'string' || !ID_RE.test(requestId)) return null;
  if (typeof at !== 'string' || !ISO_TIME_RE.test(at) || Number.isNaN(Date.parse(at))) return null;
  if (!isNonNegativeInt(ms)) return null;
  if (typeof outcome !== 'string' || !OUTCOME_SET.has(outcome)) return null;
  const validOutcome = outcome as TraceOutcome;

  if (type === 'model') {
    const round = Object.hasOwn(parsed, 'round') ? parsed.round : undefined;
    if (!isNonNegativeInt(round) || round < 1) return null;

    const rawTool = Object.hasOwn(parsed, 'tool') ? parsed.tool : undefined;
    let tool: string | undefined;
    if (rawTool !== undefined) {
      if (typeof rawTool !== 'string' || !TOOL_RE.test(rawTool)) return null;
      tool = rawTool;
    }

    const rawUsage = Object.hasOwn(parsed, 'usage') ? parsed.usage : undefined;
    const usage = parseUsage(rawUsage);
    if (usage === null) return null;

    const rawStatus = Object.hasOwn(parsed, 'status') ? parsed.status : undefined;
    let status: number | undefined;
    if (rawStatus !== undefined) {
      if (!isNonNegativeInt(rawStatus) || rawStatus < 100 || rawStatus > 599) return null;
      status = rawStatus;
    }

    const rawReason = Object.hasOwn(parsed, 'reason') ? parsed.reason : undefined;
    let reason: TraceReason | undefined;
    if (rawReason !== undefined) {
      if (typeof rawReason !== 'string' || !REASON_SET.has(rawReason)) return null;
      reason = rawReason as TraceReason;
    }

    const event: TraceEvent = { requestId, at, ms, type: 'model', round, outcome: validOutcome };
    if (tool !== undefined) event.tool = tool;
    if (usage !== undefined) event.usage = usage;
    if (status !== undefined) event.status = status;
    if (reason !== undefined) event.reason = reason;
    return event;
  }

  if (type === 'tool') {
    const round = Object.hasOwn(parsed, 'round') ? parsed.round : undefined;
    const tool = Object.hasOwn(parsed, 'tool') ? parsed.tool : undefined;
    if (!isNonNegativeInt(round) || round < 1) return null;
    if (typeof tool !== 'string' || !TOOL_RE.test(tool)) return null;
    return { requestId, at, ms, type: 'tool', round, outcome: validOutcome, tool };
  }

  if (type === 'request') {
    const rounds = Object.hasOwn(parsed, 'rounds') ? parsed.rounds : undefined;
    if (!isNonNegativeInt(rounds)) return null;
    return { requestId, at, ms, type: 'request', rounds, outcome: validOutcome };
  }

  return null;
}

async function isSafeDirectory(dir: string): Promise<boolean> {
  try {
    const st = await lstat(dir);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

/** 列出追踪目录中合法的日期文件（倒序，忽略非日期文件名与符号链接）。 */
export async function listTraceDates(dir: string): Promise<string[]> {
  if (!(await isSafeDirectory(dir))) return [];
  let entries: fs.Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const dates: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const match = FILE_RE.exec(entry.name);
    if (!match) continue;
    if (!isValidTraceDate(match[1])) continue;
    dates.push(match[1]);
  }
  dates.sort((a, b) => b.localeCompare(a));
  return dates;
}

function emptyStats(): TraceFileStats {
  return { totalLines: 0, validEvents: 0, corruptLines: 0, incompleteTail: false, truncated: false };
}

/**
 * 流式逐行读取单个日期文件。
 * 拒绝符号链接，限制最大读取字节与单行长度，妥善处理坏行和末尾正在写入的半行。
 */
export async function readTraceEvents(
  dir: string,
  date: string,
  options: TraceReadOptions = {},
): Promise<{ exists: boolean; events: TraceEvent[]; stats: TraceFileStats }> {
  if (!isValidTraceDate(date)) throw new InvalidTraceDateError();

  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const stats = emptyStats();

  if (!(await isSafeDirectory(dir))) {
    return { exists: false, events: [], stats };
  }

  const baseDir = path.resolve(dir);
  const filePath = path.join(baseDir, `${date}.jsonl`);
  if (path.dirname(filePath) !== baseDir) {
    throw new InvalidTraceDateError();
  }

  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { exists: false, events: [], stats };
    }
  } catch {
    return { exists: false, events: [], stats };
  }

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let handle: fs.promises.FileHandle;
  try {
    handle = await open(filePath, flags);
  } catch {
    return { exists: false, events: [], stats };
  }

  const events: TraceEvent[] = [];
  try {
    const fstat = await handle.stat();
    if (!fstat.isFile()) {
      return { exists: false, events: [], stats };
    }

    const chunkSize = Math.min(64 * 1024, Math.max(1024, maxFileBytes));
    const buf = Buffer.allocUnsafe(chunkSize);
    let totalBytesRead = 0;
    let lineParts: Buffer[] = [];
    let lineBytes = 0;
    let discardingOversizedLine = false;

    const finishCompleteLine = () => {
      if (discardingOversizedLine) {
        stats.totalLines++;
        stats.corruptLines++;
        discardingOversizedLine = false;
        lineParts = [];
        lineBytes = 0;
        return;
      }
      if (lineBytes === 0) return;
      const rawBuf = lineParts.length === 1 ? lineParts[0] : Buffer.concat(lineParts, lineBytes);
      lineParts = [];
      lineBytes = 0;

      const text = rawBuf.toString('utf8').replace(/\r$/, '');
      if (!text.trim()) return;
      stats.totalLines++;
      const event = parseTraceLine(text);
      if (event) {
        stats.validEvents++;
        events.push(event);
      } else {
        stats.corruptLines++;
      }
    };

    while (totalBytesRead < maxFileBytes) {
      const toRead = Math.min(buf.length, maxFileBytes - totalBytesRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, totalBytesRead);
      if (bytesRead === 0) break;
      totalBytesRead += bytesRead;

      let start = 0;
      while (start < bytesRead) {
        const nl = buf.indexOf(0x0a, start);
        const end = nl !== -1 && nl < bytesRead ? nl : bytesRead;
        const sliceLen = end - start;

        if (!discardingOversizedLine && sliceLen > 0) {
          if (lineBytes + sliceLen > maxLineBytes) {
            discardingOversizedLine = true;
            lineParts = [];
            lineBytes = 0;
          } else {
            lineParts.push(Buffer.from(buf.subarray(start, end)));
            lineBytes += sliceLen;
          }
        }

        if (nl !== -1 && nl < bytesRead) {
          finishCompleteLine();
          start = nl + 1;
        } else {
          break;
        }
      }
    }

    if (fstat.size > totalBytesRead) {
      stats.truncated = true;
    } else if (discardingOversizedLine) {
      stats.totalLines++;
      stats.corruptLines++;
    } else if (lineBytes > 0) {
      const rawBuf = lineParts.length === 1 ? lineParts[0] : Buffer.concat(lineParts, lineBytes);
      const tailText = rawBuf.toString('utf8').replace(/\r$/, '');
      if (tailText.trim()) {
        const parsed = parseTraceLine(tailText);
        if (parsed) {
          stats.totalLines++;
          stats.validEvents++;
          events.push(parsed);
        } else {
          // 末尾无换行且不是完整合法 JSON：按正在写入的半行安全忽略，不计入有效事件。
          stats.incompleteTail = true;
        }
      }
    }
  } finally {
    await handle.close();
  }

  return { exists: true, events, stats };
}

/** 计算正整数序列的 P95（最近秩法：ceil(0.95 * n) - 1）。 */
function percentile95(sortedAsc: number[]): number {
  const index = Math.min(sortedAsc.length - 1, Math.ceil(sortedAsc.length * 0.95) - 1);
  return sortedAsc[index];
}

function summarizeTokens(modelSteps: { usage?: TraceUsage }[]): TraceTokenSummary {
  let inputSum = 0;
  let outputSum = 0;
  let inputReported = 0;
  let outputReported = 0;

  for (const step of modelSteps) {
    if (step.usage?.inputTokens !== undefined) {
      inputSum += step.usage.inputTokens;
      inputReported++;
    }
    if (step.usage?.outputTokens !== undefined) {
      outputSum += step.usage.outputTokens;
      outputReported++;
    }
  }

  const modelCalls = modelSteps.length;
  return {
    modelCalls,
    inputTokens: inputReported > 0 ? inputSum : null,
    outputTokens: outputReported > 0 ? outputSum : null,
    inputReported,
    inputMissing: modelCalls - inputReported,
    outputReported,
    outputMissing: modelCalls - outputReported,
  };
}

/** 将已校验的事件列表按请求、结果、工具和 token 口径汇总。 */
export function summarizeTraceDay(
  date: string,
  events: TraceEvent[],
  stats: TraceFileStats,
  exists = true,
): TraceDayReport {
  type Group = {
    requestId: string;
    order: number;
    firstAt: string;
    lastAt: string;
    steps: TraceRequestStep[];
    requestEvent?: Extract<TraceEvent, { type: 'request' }>;
  };

  const groups = new Map<string, Group>();
  const toolDurations = new Map<string, { durations: number[]; okCount: number }>();
  const allModelSteps: { usage?: TraceUsage }[] = [];
  let toolCalls = 0;

  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    let group = groups.get(event.requestId);
    if (!group) {
      group = { requestId: event.requestId, order: i, firstAt: event.at, lastAt: event.at, steps: [] };
      groups.set(event.requestId, group);
    }
    group.lastAt = event.at;

    if (event.type === 'model') {
      allModelSteps.push(event);
      const step: TraceRequestStep = {
        type: 'model',
        round: event.round,
        at: event.at,
        ms: event.ms,
        outcome: event.outcome,
      };
      if (event.tool !== undefined) step.tool = event.tool;
      if (event.usage !== undefined) step.usage = event.usage;
      if (event.status !== undefined) step.status = event.status;
      if (event.reason !== undefined) step.reason = event.reason;
      group.steps.push(step);
    } else if (event.type === 'tool') {
      toolCalls++;
      let bucket = toolDurations.get(event.tool);
      if (!bucket) {
        bucket = { durations: [], okCount: 0 };
        toolDurations.set(event.tool, bucket);
      }
      bucket.durations.push(event.ms);
      if (event.outcome === 'ok') bucket.okCount++;
      group.steps.push({
        type: 'tool',
        round: event.round,
        at: event.at,
        ms: event.ms,
        outcome: event.outcome,
        tool: event.tool,
      });
    } else {
      group.requestEvent = event;
    }
  }

  const outcomeCounts = new Map<TraceOutcome, number>();
  const completedDurations: number[] = [];
  let completedRequests = 0;
  let okRequests = 0;

  const requestRows: { order: number; item: TraceRequestSummary }[] = [];

  for (const group of groups.values()) {
    const toolSet = new Set<string>();
    const modelSteps: { usage?: TraceUsage }[] = [];
    let maxRound = 0;

    for (const step of group.steps) {
      if (step.round > maxRound) maxRound = step.round;
      if (step.type === 'model') {
        modelSteps.push(step);
        if (step.tool) toolSet.add(step.tool);
      } else {
        toolSet.add(step.tool);
      }
    }

    const reqEvent = group.requestEvent;
    const completed = reqEvent !== undefined;
    const outcome = reqEvent ? reqEvent.outcome : null;
    if (reqEvent) {
      completedRequests++;
      completedDurations.push(reqEvent.ms);
      outcomeCounts.set(reqEvent.outcome, (outcomeCounts.get(reqEvent.outcome) ?? 0) + 1);
      if (reqEvent.outcome === 'ok') okRequests++;
    }

    requestRows.push({
      order: group.order,
      item: {
        requestId: group.requestId,
        at: reqEvent ? reqEvent.at : group.lastAt,
        startedAt: group.firstAt,
        ms: reqEvent ? reqEvent.ms : null,
        rounds: reqEvent ? reqEvent.rounds : maxRound,
        outcome,
        completed,
        tools: [...toolSet],
        usage: summarizeTokens(modelSteps),
        steps: group.steps,
      },
    });
  }

  requestRows.sort((a, b) => {
    const diff = Date.parse(b.item.at) - Date.parse(a.item.at);
    return diff !== 0 ? diff : b.order - a.order;
  });

  const tools: TraceToolStat[] = [];
  for (const [tool, bucket] of toolDurations.entries()) {
    const sorted = [...bucket.durations].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    tools.push({
      tool,
      count: sorted.length,
      okCount: bucket.okCount,
      errorCount: sorted.length - bucket.okCount,
      avgMs: Math.round(sum / sorted.length),
      p95Ms: percentile95(sorted),
      maxMs: sorted[sorted.length - 1],
    });
  }
  tools.sort((a, b) => (b.count !== a.count ? b.count - a.count : a.tool.localeCompare(b.tool)));

  const sortedReqMs = [...completedDurations].sort((a, b) => a - b);
  const outcomes: Partial<Record<TraceOutcome, number>> = {};
  for (const key of TRACE_OUTCOMES) {
    const count = outcomeCounts.get(key);
    if (count) outcomes[key] = count;
  }

  const totalRequests = requestRows.length;
  return {
    date,
    exists,
    summary: {
      requests: totalRequests,
      completedRequests,
      incompleteRequests: totalRequests - completedRequests,
      okRequests,
      okRate: totalRequests > 0 ? okRequests / totalRequests : null,
      avgMs: sortedReqMs.length > 0 ? Math.round(sortedReqMs.reduce((a, b) => a + b, 0) / sortedReqMs.length) : null,
      p95Ms: sortedReqMs.length > 0 ? percentile95(sortedReqMs) : null,
      modelCalls: allModelSteps.length,
      toolCalls,
      outcomes,
      tokens: summarizeTokens(allModelSteps),
    },
    tools,
    requests: requestRows.map(row => row.item),
    stats,
  };
}

export async function readTraceDay(
  dir: string,
  date: string,
  options: TraceReadOptions = {},
): Promise<TraceDayReport> {
  const { exists, events, stats } = await readTraceEvents(dir, date, options);
  return summarizeTraceDay(date, events, stats, exists);
}
