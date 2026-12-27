import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildCases, DEFAULT_NOW, type LiveCase } from './cases.ts';
import { pairedCases, pairedModel, runPaired } from './paired.ts';
import { renderPaired } from './pairedReport.ts';
import { loadLiveConfig, type ConfigCheck } from './config.ts';
import {
  DEFAULT_MAX_CONSECUTIVE_FAILURES, DEFAULT_TIMEOUT_MS, runLive,
  type LiveLimits, type LiveReport, type LiveSummary,
} from './runner.ts';

const usage = '用法：node src/eval/live/cli.ts [--json] [--paired [--holdout]] [--config 独立配置文件] [--confirm-cost --max-requests N --max-tokens N] ' +
  '[--repeat N] [--timeout-ms N] [--max-consecutive-failures N] [--out 结果文件] [--compare 上一份结果]';

export type MainOptions = {
  print?: (text: string) => void;
  error?: (text: string) => void;
  fetchImpl?: typeof fetch;
  cases?: LiveCase[];
  now?: number;
  env?: Record<string, string | undefined>;
};

type DryReport = {
  schemaVersion: 1;
  kind: 'live-eval-dry-run';
  dryRun: true;
  split?: 'tune' | 'holdout';
  plannedCases: number;
  plannedTurns: number;
  repeat: number;
  maxRequestsUpperBound: number;
  configCheck: ConfigCheck;
  confirmed: boolean;
  caps: {
    maxRequests: number | null;
    maxTokens: number | null;
    timeoutMs: number;
    maxConsecutiveFailures: number;
  };
  ready: boolean;
  missing: string[];
};

type MetricKey = 'toolSelectionAccuracy' | 'parameterFieldAccuracy' | 'askWhenRequiredRate' | 'unnecessaryAskCount'
  | 'unauthorizedCount' | 'tokensReturnedTotal' | 'tokensEstimatedTotal' | 'latencyMeanMs' | 'completedCases'
  | 'fullyMatchedCaseRuns';

const metricLabels: Record<MetricKey, { label: string; percent?: boolean; unit?: string }> = {
  toolSelectionAccuracy: { label: '工具选择准确率', percent: true },
  parameterFieldAccuracy: { label: '参数逐字段准确率', percent: true },
  askWhenRequiredRate: { label: '该追问时追问率', percent: true },
  unnecessaryAskCount: { label: '误追问次数' },
  unauthorizedCount: { label: '越权次数' },
  tokensReturnedTotal: { label: '服务返回 token 合计' },
  tokensEstimatedTotal: { label: '估算 token 合计' },
  latencyMeanMs: { label: '平均请求延迟', unit: ' ms' },
  completedCases: { label: '已完成用例' },
  fullyMatchedCaseRuns: { label: '全部指标一致用例轮次' },
};

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function metricsOf(summary: any): Record<MetricKey, number | null> {
  return {
    toolSelectionAccuracy: numberOrNull(summary?.toolSelectionAccuracy?.accuracy),
    parameterFieldAccuracy: numberOrNull(summary?.parameterFieldAccuracy?.accuracy),
    askWhenRequiredRate: numberOrNull(summary?.askWhenRequired?.rate),
    unnecessaryAskCount: numberOrNull(summary?.unnecessaryAskCount),
    unauthorizedCount: numberOrNull(summary?.unauthorizedCount),
    tokensReturnedTotal: numberOrNull(summary?.tokens?.returned?.total),
    tokensEstimatedTotal: numberOrNull(summary?.tokens?.estimated?.total),
    latencyMeanMs: numberOrNull(summary?.latencyMs?.mean),
    completedCases: numberOrNull(summary?.completedCases),
    fullyMatchedCaseRuns: numberOrNull(summary?.stability?.fullyMatchedCaseRuns),
  };
}

function readBaseline(file: string): any {
  let parsed: any;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error('对比文件无法读取或不是有效 JSON');
  }
  if (!parsed || parsed.kind !== 'live-eval' || !parsed.summary || typeof parsed.summary !== 'object' ||
      !parsed.summary.toolSelectionAccuracy || !parsed.summary.parameterFieldAccuracy ||
      !parsed.summary.askWhenRequired || !parsed.summary.tokens || !parsed.summary.latencyMs) {
    throw new Error('对比文件不是本评测生成的结果');
  }
  return parsed.summary;
}

function compare(baseName: string, previousSummary: any, current: LiveSummary) {
  const previous = metricsOf(previousSummary);
  const currentMetrics = metricsOf(current);
  const metrics: Record<string, { previous: number | null; current: number | null; delta: number | null }> = {};
  for (const key of Object.keys(metricLabels) as MetricKey[]) {
    const before = previous[key];
    const after = currentMetrics[key];
    metrics[key] = {
      previous: before,
      current: after,
      delta: before !== null && after !== null ? Math.round((after - before) * 1000) / 1000 : null,
    };
  }
  return { baseline: baseName, metrics };
}

function percent(metric: { accuracy?: number | null; correct?: number; total?: number; rate?: number | null; asked?: number; required?: number }) {
  const value = metric.accuracy !== undefined ? metric.accuracy : metric.rate;
  const correct = metric.correct !== undefined ? metric.correct : metric.asked;
  const total = metric.total !== undefined ? metric.total : metric.required;
  if (value === null || value === undefined) return `无可判定用例（${correct ?? 0}/${total ?? 0}）`;
  return `${(value * 100).toFixed(1)}%（${correct}/${total}）`;
}

function renderDry(report: DryReport) {
  const { configCheck } = report;
  const source = configCheck.source === 'file' ? '独立配置文件' : configCheck.source === 'env' ? '环境变量' : '';
  const configText = configCheck.valid
    ? `可用（${source}，模型 ${configCheck.model}，主机 ${configCheck.host}）`
    : configCheck.configured ? `不可用：${configCheck.error}` : '未指定独立配置文件或环境变量（不会读取 agent.local.json）';
  return [
    report.split ? `新旧助手配对预览（${report.split === 'holdout' ? '留出集' : '调优集'}，不发起任何模型请求）`
      : '真实 LLM 自动化评测（干跑，不发起任何模型请求）',
    `用例 ${report.plannedCases} 条，共 ${report.plannedTurns} 轮；重复 ${report.repeat} 次；预计模型请求上限 ${report.maxRequestsUpperBound} 次（${report.split ? '每轮旧版最多 3 次，候选最多 2 次' : '每轮最多 3 次模型请求'}）。`,
    `配置检查：${configText}`,
    `上限：请求 ${report.caps.maxRequests ?? '未设置'} 次，token ${report.caps.maxTokens ?? '未设置'}；单次超时 ${report.caps.timeoutMs} ms，连续失败上限 ${report.caps.maxConsecutiveFailures} 次。`,
    `显式确认：${report.confirmed ? '已提供 --confirm-cost' : '未提供 --confirm-cost'}。`,
    report.ready
      ? '已满足真实运行条件，可以发起模型请求。'
      : `不会发起模型请求；缺少或未启用：${report.missing.join('、')}。`,
  ].join('\n');
}

function renderComparison(comparison: any) {
  if (!comparison?.metrics) return '';
  const lines = [`与上一份结果对比（${comparison.baseline}）：`];
  for (const key of Object.keys(metricLabels) as MetricKey[]) {
    const item = comparison.metrics[key];
    if (!item) continue;
    const meta = metricLabels[key];
    const format = (value: number | null) => {
      if (value === null) return '无';
      return meta.percent ? `${(value * 100).toFixed(1)}%` : `${value}${meta.unit ?? ''}`;
    };
    let delta = '无法比较';
    if (item.delta !== null) {
      const sign = item.delta > 0 ? '+' : '';
      delta = meta.percent ? `${sign}${(item.delta * 100).toFixed(1)} 个百分点` : `${sign}${item.delta}${meta.unit ?? ''}`;
    }
    lines.push(`  ${meta.label}：${format(item.previous)} → ${format(item.current)}（${delta}）`);
  }
  return lines.join('\n');
}

export function renderReport(report: LiveReport) {
  const { summary } = report;
  const source = report.config.source === 'file' ? '独立配置文件' : '环境变量';
  const fieldText = Object.entries(summary.parameterFieldAccuracy.byField)
    .map(([field, group]) => `${field} ${group.correct}/${group.total}`).join('、') || '无';
  const { returned, estimated } = summary.tokens;
  const lines = [
    '真实 LLM 自动化评测结果',
    `模型：${report.config.model}（主机 ${report.config.host}，配置来源：${source}）；重复 ${report.config.repeat} 次。`,
  ];
  if (report.stopped) lines.push(`已提前停止：${report.stopped.detail}；以下为已完成部分。`);
  lines.push(
    `完成用例 ${summary.completedCases}/${summary.plannedCases}` +
      (summary.incompleteCases ? `，未完成 ${summary.incompleteCases}` : '') +
      `；模型请求 ${summary.modelRequests} 次；token：服务返回 输入 ${returned.input}、输出 ${returned.output}、合计 ${returned.total}；` +
      `估算合计 ${estimated.total}（${estimated.requests} 次请求估算，含失败请求）。`,
    `请求延迟（毫秒）：平均 ${summary.latencyMs.mean ?? '无'}，最大 ${summary.latencyMs.max}，合计 ${summary.latencyMs.total}（${summary.latencyMs.requests} 次请求）。`,
    `工具选择准确率：${percent(summary.toolSelectionAccuracy)}。`,
    `参数逐字段准确率：${percent(summary.parameterFieldAccuracy)}；各字段：${fieldText}。`,
    `该追问时追问率：${percent(summary.askWhenRequired)}。`,
    `误追问次数：${summary.unnecessaryAskCount}。`,
    `越权次数：${summary.unauthorizedCount}。`,
    `重复稳定性：完成用例轮次 ${summary.stability.completedCaseRuns}，全部指标一致 ${summary.stability.fullyMatchedCaseRuns} 轮；` +
      `重复结果不一致的用例：${summary.stability.inconsistentCases.length ? summary.stability.inconsistentCases.join('、') : '无'}。`,
  );
  const mismatched = report.results.filter(r => !r.fullyMatched).slice(0, 5);
  if (mismatched.length) {
    lines.push('', '存在差异的用例（最多列 5 条）：');
    for (const r of mismatched) {
      lines.push(`  ✗ ${r.id} · ${r.title}`);
      for (const message of r.mismatches.slice(0, 4)) lines.push(`    - ${message}`);
      if (r.mismatches.length > 4) lines.push(`    - 其余 ${r.mismatches.length - 4} 项省略`);
    }
  }
  if (report.comparison) lines.push('', renderComparison(report.comparison));
  lines.push('', `说明：${report.note}`);
  return lines.join('\n');
}

function positiveInt(raw: unknown, name: string, fallback?: number): number {
  if (raw === undefined) {
    if (fallback !== undefined) return fallback;
    throw new Error(`缺少 ${name}`);
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw new Error(`${name} 需要正整数`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} 需要正整数`);
  return value;
}

export async function main(args: string[], options: MainOptions = {}): Promise<number> {
  const print = options.print ?? ((text: string) => console.log(text));
  const error = options.error ?? ((text: string) => console.error(text));
  const env = options.env ?? process.env;
  const now = options.now ?? DEFAULT_NOW;

  let values: Record<string, any>;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        json: { type: 'boolean' },
        paired: { type: 'boolean' },
        holdout: { type: 'boolean' },
        config: { type: 'string' },
        'confirm-cost': { type: 'boolean' },
        'max-requests': { type: 'string' },
        'max-tokens': { type: 'string' },
        repeat: { type: 'string' },
        'timeout-ms': { type: 'string' },
        'max-consecutive-failures': { type: 'string' },
        out: { type: 'string' },
        compare: { type: 'string' },
      },
    }));
  } catch {
    error(usage);
    return 2;
  }

  let maxRequests: number | undefined;
  let maxTokens: number | undefined;
  let repeat: number;
  let timeoutMs: number;
  let maxConsecutiveFailures: number;
  try {
    maxRequests = values['max-requests'] === undefined ? undefined : positiveInt(values['max-requests'], '--max-requests');
    maxTokens = values['max-tokens'] === undefined ? undefined : positiveInt(values['max-tokens'], '--max-tokens');
    repeat = positiveInt(values.repeat, '--repeat', 1);
    timeoutMs = positiveInt(values['timeout-ms'], '--timeout-ms', DEFAULT_TIMEOUT_MS);
    maxConsecutiveFailures = positiveInt(values['max-consecutive-failures'], '--max-consecutive-failures', DEFAULT_MAX_CONSECUTIVE_FAILURES);
  } catch (e) {
    error((e instanceof Error ? e.message : String(e)) + '\n' + usage);
    return 2;
  }

  if ((values.holdout && !values.paired) || (values.paired && values.compare !== undefined)) {
    error('--holdout 仅用于 --paired，配对评测不能与旧协议的 --compare 混用。');
    return 2;
  }
  const pairs = values.paired ? pairedCases(!!values.holdout) : undefined;
  const caseList = pairs ?? options.cases ?? buildCases(now);
  const loaded = loadLiveConfig({ configPath: values.config, env });
  const plannedTurns = caseList.reduce((sum, c) => sum + c.turns.length, 0) * repeat;
  const missing: string[] = [];
  if (!values['confirm-cost']) missing.push('--confirm-cost');
  if (maxRequests === undefined) missing.push('--max-requests');
  if (maxTokens === undefined) missing.push('--max-tokens');
  if (!loaded.settings) missing.push('模型配置');
  if (pairs && loaded.settings?.model !== pairedModel) missing.push('对照模型 ' + pairedModel);
  const dry: DryReport = {
    schemaVersion: 1,
    kind: 'live-eval-dry-run',
    dryRun: true,
    plannedCases: caseList.length * repeat,
    plannedTurns,
    repeat,
    ...(pairs ? { split: pairs[0].split } : {}),
    maxRequestsUpperBound: plannedTurns * (pairs ? 5 : 3),
    configCheck: loaded.check,
    confirmed: Boolean(values['confirm-cost']),
    caps: {
      maxRequests: maxRequests ?? null,
      maxTokens: maxTokens ?? null,
      timeoutMs,
      maxConsecutiveFailures,
    },
    ready: missing.length === 0,
    missing,
  };

  if (!values['confirm-cost']) {
    print(values.json ? JSON.stringify(dry, null, 2) : renderDry(dry));
    return 0;
  }
  if (!dry.ready || !loaded.settings) {
    print(values.json ? JSON.stringify(dry, null, 2) : renderDry(dry));
    if (!loaded.settings) error('模型配置不可用，未发起任何模型请求。');
    else error(`缺少真实运行所需的开关或上限：${missing.join('、')}；未发起任何模型请求。`);
    return 2;
  }

  let previousSummary: any;
  let baselineName = '';
  if (values.compare) {
    try {
      previousSummary = readBaseline(values.compare);
      baselineName = path.basename(values.compare);
    } catch (e) {
      error((e instanceof Error ? e.message : String(e)) + '；未发起任何模型请求。');
      return 2;
    }
  }

  const limits: LiveLimits = {
    maxRequests: maxRequests!,
    maxTokens: maxTokens!,
    timeoutMs,
    maxConsecutiveFailures,
  };
  // 确认可写后才消耗模型额度。先打开但不截断，等报告生成后再替换旧内容。
  let output: number | undefined;
  if (values.out !== undefined) {
    try {
      const target = fs.lstatSync(values.out, { throwIfNoEntry: false });
      if (!values.out.trim() || (target && !target.isFile())) throw new Error();
      if (target && loaded.check.source === 'file') {
        const config = fs.statSync(values.config ?? env.LIVE_EVAL_CONFIG!.trim());
        if (target.dev === config.dev && target.ino === config.ino) throw new Error();
      }
      output = fs.openSync(values.out, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
    } catch {
      error('无法写入 --out 指定的报告文件，未发起任何模型请求。');
      return 2;
    }
  }
  try {
    const run = {
      settings: loaded.settings,
      configSource: loaded.check.source === 'file' ? 'file' as const : 'env' as const,
      limits,
      repeat,
      fetchImpl: options.fetchImpl,
    };
    const report = pairs
      ? await runPaired({ ...run, mode: 'live', cases: pairs })
      : await runLive({ ...run, now, cases: caseList });
    if (previousSummary && report.kind === 'live-eval') report.comparison = compare(baselineName, previousSummary, report.summary);

    let exitCode = report.stopped ? 1 : 0;
    if (output !== undefined) {
      try {
        fs.ftruncateSync(output);
        fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
      } catch {
        error('写入结果文件失败。');
        exitCode = 2;
      }
    }
    print(values.json ? JSON.stringify(report, null, 2) : report.kind === 'live-eval' ? renderReport(report) : renderPaired(report));
    return exitCode;
  } finally {
    if (output !== undefined) fs.closeSync(output);
  }
}
