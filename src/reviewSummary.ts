import type { ReplayEvent } from './replay.ts';
import type { ObservedCell } from './requestObservation.ts';
import { formatMs, money } from './util.ts';
import { runtimeLabel } from './core/runtime.ts';

type Plan = Extract<ReplayEvent, { kind: 'plan' }>;
type Request = Extract<ReplayEvent, { kind: 'request' | 'sending' }>;
const phase = {
  waiting: '等待', preflight: '预检', prearm: '备单', calibration: '校时', recheck: '开售前复核', snipe: '准点',
  prefetch: '库存预取', poll: '轮询', watch: '捡漏', sample: '补采', finish: '收尾',
};
const label = (s: string) => /^[\p{Script=Han}，。 、（）？！0-9]{1,60}$/u.test(s) && !/\d{6}/.test(s) ? s : '待核对';
const responseCode = (s?: string) => s && /^[A-Z_]{1,96}$/.test(s) ? s : '未知';
const slot = (court: string, window: string[]) =>
  court.split('/').every(c => /^[ABV]\d{1,2}$/.test(c)) && window.length === 2 && window.every(t => /^\d\d:\d\d$/.test(t))
    ? court + ' ' + window.join('–') : '场次未知';
const signed = (n: number) => (Math.round(n) >= 0 ? '+' : '') + Math.round(n);
const relative = (stamp: number | undefined, t: number) => stamp == null ? '未知' : signed(stamp - t);
const local = (stamp: number | undefined, req: Request, t: number) =>
  stamp == null ? '未知' : signed(stamp + (req.offsetMs ?? 0) - t) + (req.offsetMs == null ? '†' : '');

/** 只用一次响应内首尾连续的开售格，不能将分页、半场或未开售拼成完整库存。 */
function availability(rows: ObservedCell[], [from, to]: string[]) {
  let cursor = from;
  let state = '可订';
  while (cursor < to) {
    const row = rows.find(c => c.start === cursor && c.end > cursor && c.end <= to);
    if (!row?.open || (row.inventory !== 1 && row.inventory !== 0)) return;
    if (row.own) state = '本人订单';
    else if (row.locked && state !== '本人订单') state = '锁定';
    else if (!row.inventory && state === '可订') state = '无货';
    cursor = row.end;
  }
  return state;
}

type Seen = { sent: number; first?: string; last?: string; empty?: string; lock?: string; own?: string; restored?: boolean };

function inventory(plan: Plan, requests: Request[], lines: string[]): void {
  const snapshots = new Map<string, ObservedCell[]>();
  const seen = new Map<string, Seen>();
  const targets = plan.choices ?? plan.courts.flatMap(c => plan.windows.map(window => ({ courts: [c], window })));
  let samples = 0;
  let early = 0;
  let first: Request | undefined;
  for (const req of requests) {
    if (req.api !== 'reserve.matrix.price' || req.code !== 'SUCCESS' || req.received == null) continue;
    const page = req.pageNo + '/' + req.pageSize + '/';
    if (req.cells) snapshots.set(page + req.received, req.cells);
    const cells = req.cells ?? snapshots.get(page + req.sameAs);
    if (!cells?.length) continue;
    const at = local(req.received, req, plan.releaseAt);
    const grouped = Map.groupBy(cells, c => c.court);
    let full = false;
    for (const { courts, window } of targets) {
      const states = courts.map(c => availability(grouped.get(c) ?? [], window));
      if (!states.length || states.includes(undefined)) continue;
      const key = slot(courts.join('/'), window);
      const s: Seen = seen.get(key) ?? { sent: req.sent };
      if (s.sent > req.sent) continue;
      s.sent = req.sent;
      seen.set(key, s);
      full = true;
      if (states.includes('本人订单')) s.own ??= at;
      else if (states.includes('锁定')) s.lock ??= at;
      else if (states.includes('无货')) s.empty ??= at;
      else {
        if (s.empty || s.lock) s.restored = true;
        s.first ??= at;
        s.last = at;
      }
    }
    if (full) {
      first ??= req;
      if (req.phase === 'sample') samples++;
      const age = req.received + (req.offsetMs ?? 0) - plan.releaseAt;
      if (age >= 0 && age <= 5000) early++;
    }
  }
  lines.push('', '## 库存观测', '');
  if (!first) {
    lines.push('无开售后完整时段观测，无法判断哪些场地先无货。');
    return;
  }
  if (plan.mode !== 'watch') {
    const create = requests.find(r => r.api === 'trade.order.create');
    const gap = create && requests.indexOf(create) < requests.indexOf(first)
      ? '首次建单返回前无完整时段观测。' : '';
    lines.push('首个已开放整段样本返回于 ' + local(first.received, first, plan.releaseAt) + ' ms。' + gap +
      '开售后前 5 秒' + (early ? '有 ' + early + ' 份完整时段观测。' : '无完整时段观测。') +
      '补采收到 ' + samples + ' 份含完整时段的快照。', '');
  }
  lines.push('| 场地与时段 | 首次可订 | 最后可订 | 首见无货 | 其他观测 |', '|---|---|---|---|---|');
  for (const [name, s] of seen) {
    const extra = [s.lock && '锁定 ' + s.lock, s.own && '本人订单 ' + s.own, s.restored && '曾恢复可订'].filter(Boolean);
    lines.push('| ' + [name, s.first, s.last, s.empty, extra.join('，')].map(v => v || '—').join(' | ') + ' |');
  }
  lines.push('', '按响应返回时间统计，未开售、时段不完整及晚到的旧查询不计。破折号表示未观测到。无法据此确定锁场或成交时刻。');
}

export function reviewSummary(events: ReplayEvent[], written = false): string {
  const plan = events.findLast(e => e.kind === 'plan');
  if (!plan) return '# 预约复盘\n\n复盘不可用，缺少任务信息，无法还原。\n';
  const t = plan.releaseAt;
  const end = events.findLast(e => e.kind === 'end');
  const flex = plan.zoneFirst && plan.courtsNeeded === 2 && plan.allowSingleFallback === true;
  const booked = end?.court && end.window && slot(end.court, end.window);
  const count = (flex || plan.choices) && booked && booked !== '场次未知' && end?.court ? end.court.split('/').length + ' 块' : '';
  const result = end
    ? [label(end.outcome), count, booked, end.payment && label(end.payment), end.amount != null && money(end.amount)].filter(Boolean).join(' · ')
    : '监控已启用，等待结果';
  const caps = (divisor: number) => '原价上限 ' + money(Math.floor(plan.maxPrice / divisor)) +
    (plan.cardPay && plan.maxCardPayment != null ? '，扣卡上限 ' + money(Math.floor(plan.maxCardPayment / divisor)) : '');
  const totals = plan.choices?.map(c => c.courts.length * (parseInt(c.window[1], 10) - parseInt(c.window[0], 10)));
  const limits = totals
    ? [4, 2].filter(hours => totals.includes(hours)).map(hours => `合计 ${hours} 小时，` + caps(4 / hours)).join('。')
    : flex ? '双场' + caps(1) + '。单场' + caps(2) : caps(1);
  const bounds = !plan.confirm ? '只探路' : limits +
    (plan.cardPay ? (plan.allowFullPrice ? '，允许原价建待付单' : '，仅接受卡价') : '，手动付款');
  const lines = [
    '# 预约复盘 · ' + plan.date, '', '**' + result + '**', '',
    '- ' + (plan.mode === 'watch' ? '开始捡漏' : '计划开售') + ' ' + formatMs(t) + '（北京时间）',
  ];
  const recovered = events.findLast(e => e.kind === 'plan' && e.restored);
  const source = recovered ? '任务恢复' + (recovered === plan ? '' : '后调整') : '新建任务';
  lines.push(`- ${source} · ${plan.runtime ? runtimeLabel(plan.runtime) : '旧记录未注明运行版本'}`);
  if (written) lines.push('- 复盘记录已写入，报告截至 ' + formatMs(events.at(-1)!.at));
  if (plan.choices) {
    const ordered = plan.choices.map((c, i) => `${i + 1}. ${slot(c.courts.join('/'), c.window)}`);
    lines.push('- ' + bounds, '- 按指定顺序，只订一组', '', ...ordered.slice(0, 5), '');
    if (ordered.length > 5) {
      const rest = totals!.slice(5).every(h => h === 2) ? '单场兜底' : '后续候选';
      lines.push('<details>', `<summary>${rest}（${ordered.length - 5} 组）</summary>`, '', ...ordered.slice(5), '', '</details>', '');
    }
  } else {
    lines.push(
      '- ' + (flex ? '同一时段 2 块优先，1 块兜底' : plan.courtsNeeded + ' 块') + ' · ' + plan.windows.map(w => w.join('–')).join(' → '),
      '- ' + (plan.zoneFirst ? '区域优先 · ' : '') + plan.courts.join(' → '),
      '- ' + bounds,
    );
  }
  const aim = events.findLast(e => e.kind === 'aim');
  if (aim) lines.push('- 计划发出 ' + relative(aim.sendAt, t) + ' ms，预计到达 ' + signed(aim.marginMs) + ' ms');
  const prep = events.findLast(e => e.kind === 'candidates');
  if (prep) lines.push('- 备单 ' + prep.options.length + ' 组' + (prep.options.length > 3 ? '，前 3 组为 ' : '  ') +
    prep.options.slice(0, 3).map(o => slot(o.court, o.window)).join(' → '));
  const requests: Request[] = [];
  const rows: string[] = [];
  const waiting = new Map<string, number>();
  let choice = '场次未知';
  let first: Request | undefined;
  for (const e of events) {
    if (e === aim) first = undefined;
    if (e.kind === 'clock') lines.push('- 校时偏差 ' + signed(e.offset) + ' ms，最短往返 ' + Math.round(e.rtt) + ' ms，样本 ' + e.samples + ' 个');
    if (e.kind === 'choice') choice = slot(e.court, e.window);
    if (e.kind === 'request' && (e.phase !== 'prefetch' || e.received != null)) requests.push(e);
    if (e.kind !== 'request' && e.kind !== 'sending') continue;
    const pay = e.api === 'trade.pay.startCardPay';
    if (!pay && e.api !== 'trade.order.create') continue;
    // 首发回包缺失时，后续请求的网关时间不能替代它。
    if (!pay && e.phase === 'snipe' && (!first || (first.kind === 'sending' && first.sent === e.sent))) first = e;
    const key = e.api + '/' + e.sent;
    const index = waiting.get(key) ?? rows.length;
    if (e.kind === 'sending') waiting.set(key, index);
    else waiting.delete(key);
    const when = [local(e.sent, e, t), relative(e.arrived, t), local(e.received, e, t)].join(' / ');
    const duration = e.elapsedMs == null ? '未知' : Math.round(e.elapsedMs);
    const rate = pay || e.card == null ? '' : e.card ? '卡价 ' : '原价 ';
    const amount = e.amount == null ? '未知' : rate + money(e.amount);
    const code = [phase[e.phase], e.kind === 'sending' ? '未收到回包，待核对' : responseCode(e.code),
      e.orderStatus && responseCode(e.orderStatus)].filter(Boolean).join(' · ');
    rows[index] = '| ' + [pay ? '储值卡支付' : choice, when, duration, amount, code].join(' | ') + ' |';
  }
  if (!end && !requests.length && !rows.length) return lines.join('\n') + '\n';
  const recheck = requests.find(r => r.phase === 'recheck' && r.api === 'reserve.matrix.price');
  if (recheck) lines.push(`- 开售前复核：相对开售 ${local(recheck.sent, recheck, t)} ms 发出，${local(recheck.received, recheck, t)} ms 返回，${responseCode(recheck.code)}`);
  if (aim && first) {
    lines.push(`- 首发时序（相对开售，毫秒）　计划发出 ${relative(aim.sendAt, t)}，客户端发出 ${local(first.sent, first, t)}，网关收到 ${relative(first.arrived, t)}，本地回包 ${local(first.received, first, t)}`);
  }
  if (aim && first?.arrived != null) {
    const delta = Math.round(first.arrived - t - aim.marginMs);
    const difference = delta === 0 ? '与计划一致' : '比计划' + (delta > 0 ? '晚 ' : '早 ') + Math.abs(delta) + ' ms';
    lines.push('- 首发实际到达 ' + relative(first.arrived, t) + ' ms，' + difference + '（网关时钟）');
  }
  const stages = events.filter(e => e.kind === 'stage');
  if (stages.length) lines.push('- 流程 · ' + [...new Set(stages.map(e => label(e.code)))].join(' → '));
  lines.push('', '## 建单与支付', '', '相对' + (plan.mode === 'watch' ? '捡漏开始' : '开售') + '的毫秒数，† 表示未校时的本机时间。网关收到请求的时间仅在回包包含该证据时显示。', '');
  if (rows.length) lines.push('| 场地与时段 | 发出 / 网关收到 / 返回 | 往返 | 金额 | 接口回包 |', '|---|---|---|---|---|', ...rows);
  else lines.push('未记录到建单或支付请求。');
  const prefetch = requests.filter(r => r.phase === 'prefetch' && r.api === 'reserve.matrix.price');
  if (prefetch.length) {
    const hits = stages.filter(e => e.code === '采用预取库存').length;
    lines.push('', '## 库存预取', '', `采用预取库存 ${hits} 次。`, '',
      '| 轮次 | 相对开售发出 ms | 相对开售返回 ms | 耗时 ms | 结果 |', '|---|---|---|---|---|');
    for (const [i, r] of prefetch.entries()) {
      const elapsed = r.elapsedMs == null ? '未知' : Math.round(r.elapsedMs);
      lines.push('| ' + [i + 1, local(r.sent, r, t), local(r.received, r, t), elapsed, responseCode(r.code)].join(' | ') + ' |');
    }
  }
  inventory(plan, requests, lines);
  if (requests.length) {
    lines.push('', '## 请求统计', '', '| 接口 | 回包或异常次数 | 中位耗时 ms | 最长耗时 ms | 非成功码 |', '|---|---|---|---|---|');
    const group = (r: Request) => (recheck || prefetch.length) && r.api === 'reserve.matrix.price' ? r.api + '（' + phase[r.phase] + '）' : r.api;
    for (const [api, items] of Map.groupBy(requests, group)) {
      const times = items.flatMap(i => i.elapsedMs == null ? [] : [i.elapsedMs]).sort((a, b) => a - b);
      const mid = Math.floor(times.length / 2);
      const median = times.length % 2 ? times[mid] : (times[mid - 1] + times[mid]) / 2;
      const failures = Map.groupBy(items.filter(i => i.code !== 'SUCCESS'), i => responseCode(i.code));
      const codes = Array.from(failures, ([code, results]) => code + ' × ' + results.length).join('，');
      lines.push('| ' + [api, items.length, times.length ? Math.round(median) : '—', times.length ? Math.round(times.at(-1)!) : '—', codes || '—'].join(' | ') + ' |');
    }
  }
  return lines.join('\n') + '\n';
}
