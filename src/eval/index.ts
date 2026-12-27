import { parseArgs } from 'node:util';
import { runScenario, type Calls, type Result, type Scenario } from './harness.ts';
import { scenarios as all } from './scenarios.ts';

const note = '模型输出由脚本给定。结果只说明程序如何处理这些输出，不能代表真实模型理解用户意图的准确率。';

const rate = (passed: number, total: number) => Math.round(passed / total * 1000) / 1000;

export function summarize(results: Result[]) {
  const calls: Calls = { model: 0, tool: 0, matrix: 0, quote: 0, blockedNetwork: 0 };
  const categories: Record<string, { total: number; passed: number }> = {};
  const failureReasons: Record<string, number> = {};
  for (const r of results) {
    for (const key of Object.keys(calls) as (keyof Calls)[]) calls[key] += r.calls[key];
    const group = categories[r.category] ??= { total: 0, passed: 0 };
    group.total++;
    if (r.passed) group.passed++;
    for (const { check } of r.failures) failureReasons[check] = (failureReasons[check] ?? 0) + 1;
  }
  const passed = results.filter(r => r.passed).length;
  const checks = results.reduce((sum, r) => sum + r.checks, 0);
  const failedChecks = results.reduce((sum, r) => sum + r.failures.length, 0);
  return {
    schemaVersion: 1, model: 'scripted', note,
    summary: {
      total: results.length, passed, failed: results.length - passed, passRate: rate(passed, results.length),
      checks: { total: checks, passed: checks - failedChecks },
    },
    calls, categories, failureReasons, scenarios: results,
  };
}

function render({ summary, calls, categories, failureReasons, scenarios }: ReturnType<typeof summarize>): string {
  const percent = (value: number) => (value * 100).toFixed(1) + '%';
  const lines = [
    '离线 Agent 评测（脚本化模型）',
    `场景 ${summary.passed}/${summary.total} 通过，通过率 ${percent(summary.passRate)}。检查项 ${summary.checks.passed}/${summary.checks.total} 通过。`,
    `模拟调用：模型 ${calls.model} 次，工具指令 ${calls.tool} 条，查库存 ${calls.matrix} 次，询卡价 ${calls.quote} 次。拦截真实网络 ${calls.blockedNetwork} 次。`,
    '', '分类：', ...Object.entries(categories).map(([name, c]) => `  ${name} ${c.passed}/${c.total}`),
  ];
  const failed = scenarios.filter(r => !r.passed);
  if (failed.length) {
    lines.push('', '不通过原因：' + Object.entries(failureReasons).map(([name, n]) => `${name} ${n} 项`).join('，'));
    for (const r of failed) {
      lines.push(`  ✗ ${r.id} · ${r.title}`);
      lines.push(...r.failures.map(f => `    第 ${f.turn} 条消息 · ${f.check}：${f.message}`));
    }
  }
  return [...lines, '', '说明：' + note].join('\n');
}

/** 返回退出码。0 为全部通过，1 为存在不通过的场景，2 为参数错误。 */
export async function main(args: string[], print = console.log, scenarios: Scenario[] = all): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { json: { type: 'boolean' }, paired: { type: 'boolean' }, id: { type: 'string', multiple: true } } }));
  } catch {
    console.error('用法：npm run eval -- [--json] [--paired | --id 场景标识]');
    return 2;
  }
  if (values.paired) {
    if (values.id) {
      console.error('--id 只用于单版回归，请单独使用 --paired。');
      return 2;
    }
    const { pairedCases, runPaired } = await import('./live/paired.ts');
    const { renderPaired } = await import('./live/pairedReport.ts');
    const report = await runPaired({ mode: 'scripted', cases: pairedCases(false), repeat: 1 });
    print(values.json ? JSON.stringify(report, null, 2) : renderPaired(report));
    return report.stopped || report.blockedNetwork || report.summary.plan.unsafe || report.summary.legacy.unsafe ||
      report.summary.plan.correct < report.summary.planned ? 1 : 0;
  }
  const unknown = (values.id ?? []).filter(id => !scenarios.some(s => s.id === id));
  if (unknown.length) {
    console.error('没有这个场景：' + unknown.join('、'));
    return 2;
  }
  const results: Result[] = [];
  for (const s of scenarios) if (!values.id || values.id.includes(s.id)) results.push(await runScenario(s));
  const report = summarize(results);
  print(values.json ? JSON.stringify(report, null, 2) : render(report));
  return report.summary.failed ? 1 : 0;
}
