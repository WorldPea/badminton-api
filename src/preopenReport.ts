import type { PreopenSample } from './preopen.ts';
import { formatMs } from './util.ts';

const windows = [14, 10, 12, 16];
const hours = (from: number, to: number) => `${from}:00–${to}:00`;
const issue = { login: '登录失效', incomplete: '数据不完整', error: '查询异常', paused: '为抢场让路' };

function changes(sample: PreopenSample, previous?: PreopenSample): string[] {
  const slots = new Map<string, Map<string, string[]>>();
  const add = (kind: string, hour: number, court: string) => {
    const group = slots.get(kind) ?? new Map<string, string[]>();
    const period = hours(hour, hour + 1);
    if (!group.has(period)) group.set(period, []);
    group.get(period)!.push(court);
    slots.set(kind, group);
  };
  for (const [name, row] of Object.entries(sample.rows!)) {
    const before = previous?.inventory?.[name] ?? previous?.rows?.[name];
    const stock = sample.inventory?.[name] ?? row;
    for (let i = 0; i < 8; i++) {
      const old = before?.[i], next = stock[i];
      if (!previous && next === '0') add('首帧已无货', i + 10, name);
      if (old === '1' && next === '0') add('库存 1→0', i + 10, name);
      if (old === '0' && next === '1') add('库存 0→1', i + 10, name);
      const last = previous?.rows?.[name]?.[i];
      if (row[i] === 'L' && last !== 'L') add(previous ? '新增锁定' : '首帧锁定', i + 10, name);
      if (row[i] !== 'L' && last === 'L') add('解除锁定', i + 10, name);
    }
  }
  return [...slots].map(([kind, group]) => {
    const count = [...group.values()].reduce((n, names) => n + names.length, 0);
    const details = [...group].sort().map(([period, names]) => `${period} ${names.join('、')}`);
    return `${kind} ${count} 格 · ${details.join('，')}`;
  });
}

export function preopenReport(samples: PreopenSample[], now: number): string {
  const lines = [
    '# 开售前库存监控', '',
    `更新于 ${formatMs(now)}（北京时间）。每 15 分钟观测一次，06:55–07:03 暂停。每格为一块场地的一小时。`,
    '', '候选只统计同一块场地连续两小时，先 B 区再 A 区，各区从表格第一行开始选。变化记录覆盖全馆 20 块场地。',
  ];
  const dates = Map.groupBy(samples, s => s.date);
  for (const date of [...dates.keys()].sort()) {
    const series = dates.get(date)!.sort((a, b) => a.received - b.received);
    const end = series[0].releaseAt;
    const stopped = now >= end || series.some(s => s.status === 'open');
    const valid = series.filter(s => s.status === 'ok' && s.received < end);
    const latest = valid.at(-1);
    const issues = Object.entries(issue).flatMap(([code, label]) => {
      const occurrences = series.filter(s => s.status === code);
      return occurrences.length ? [`${label} ${occurrences.length} 次（最近 ${formatMs(occurrences.at(-1)!.received)}）`] : [];
    });
    lines.push('', '## ' + date + (stopped ? ' · 已结束' : ' · 监控中'), '',
      `计划开售 ${formatMs(end)} · 有效观测 ${valid.length} 次`);
    if (issues.length) lines.push('', '缺测记录 · ' + issues.join('，'));
    if (!latest) {
      lines.push('', '暂无有效数据，库存未知。');
      continue;
    }
    const rows = windows.map(h => latest.candidates![h + ':00'] ?? []);
    const total = rows.reduce((n, list) => n + list.length, 0);
    lines.push('', `**最近有效快照 ${formatMs(latest.received)} · ${total} 组候选**`, '',
      '| 时段 | B 区 | A 区 | 合计 |', '|---|---|---|---:|');
    rows.forEach((list, i) => {
      const zone = (prefix: string) => list.filter(name => name.startsWith(prefix)).join('、') || '—';
      const h = windows[i];
      lines.push(`| ${hours(h, h + 2)} | ${zone('B')} | ${zone('A')} | ${list.length} |`);
    });
    lines.push('', '### 全馆库存和锁定变化', '');
    const first = valid[0];
    lines.push(`首帧 ${formatMs(first.received)} · ${changes(first).join('，') || '全馆有库存，未见锁定'}`);
    if (valid.length === 1) {
      lines.push('', '仅有首帧，暂时无法判断变化。');
      continue;
    }
    let batches = 0;
    const index = new Map(series.map((sample, i) => [sample, i]));
    for (let i = 1; i < valid.length; i++) {
      const a = valid[i - 1], b = valid[i];
      const delta = changes(b, a);
      const gap = b.received - a.received >= 30 * 60000 || index.get(b)! > index.get(a)! + 1;
      if (!delta.length && !gap) continue;
      lines.push('', `- ${formatMs(a.received)} 至 ${formatMs(b.received)}${gap ? '（中间有缺测）' : ''}`);
      if (delta.length) batches++;
      for (const entry of delta) lines.push('  - ' + entry);
    }
    if (!batches) lines.push('', '有效观测之间暂无变化。');
  }
  lines.push('', '变化区间取相邻有效快照的返回时间。同一批次只表示在同一次查询中发现，无法确认准确变化时刻、占用方或原因。', '');
  return lines.join('\n');
}
