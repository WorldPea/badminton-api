import { randomUUID } from 'node:crypto';
import type { EpisodeReason } from '../../../episodeEvent.ts';
import { addDays, dateFromMs, formatMs, isWeekend } from '../../../shared/time.ts';
import { validDate } from './draft.ts';
import { canReference, type createEpisodeStore, type Episode } from './episodeStore.ts';
import { plain } from './preferences.ts';
import { numberOf, readRequest } from './semantics.ts';
import type { AgentConfig } from './types.ts';

const modes = { immediate: '即时订场', watch: '捡漏', release: '定时抢场' };
const evidence = { execution: '执行结果', receipt: '建单记录', lookup: '查单结果', closed: '关单回执', refund: '退款请求' };
const reasons: Record<EpisodeReason, string> = {
  ordered: '只展示当时记录的结果，当前状态以查单为准。',
  'dry-run': '当时只探路，命中场次后未建单。',
  'already-booked': '发现已有本人订单，停止本次尝试。请核对原单。',
  'all-started': '目标时段均已截止。',
  'not-on-sale': '截至当次查询，未观测到目标时段开售。',
  'not-enough': '当次在指定范围内没有凑齐符合条件的场次。',
  'over-price': '未通过原价上限检查。',
  cancelled: '任务已取消，未继续订场。',
  taken: '场馆明确返回场次已被预订或无货。',
  locked: '当次场次锁定失败，无法据此判断之后的库存。',
  refused: '建单被拒或未通过保护条件，具体原因需核对。',
  limited: '查询遇到限流，无法据此判断有没有余场。',
  risk: '收到账号风险或验证提示，请先核对账号。',
  network: '网络异常或超时，没有可靠的场次结论。',
  login: '订场登录状态失效。',
  unknown: '建单结果未知，请先核对本人订单，勿重复建单或付款。',
  interrupted: '执行中断或错过执行时间，未取得完整结果。',
  error: '没有足够证据确认原因，无法判断场地是否售罄。',
};

const pending = (e: Episode) => e.reason === 'unknown' || e.resolution === 'refund-check' || (e.payment === 'unknown' && !e.resolution);
function status(e: Episode) {
  if (e.resolution) return { closed:'订单已关闭', refunded:'已全额退款', refunding:'退款处理中', 'refund-check':'退款状态待核对' }[e.resolution];
  if (e.reason === 'ordered') return e.payment === 'paid' ? '已建单，已确认支付'
    : e.payment === 'unpaid' ? '已建单，当时待付款' : '已建单，支付结果待核对';
  if (e.reason === 'unknown') return '建单结果待核对';
  if (e.reason === 'dry-run') return '探路命中，未建单';
  return e.reason === 'cancelled' ? '任务已取消' : '未取得本次建单回执';
}
const describe = (e: Episode, tz: string, allowUse: boolean) => {
  const { plan: p } = e;
  const target = p.choices
    ? p.choices.map(c => c.window.join('–') + ' ' + c.courts.join('、')).join(' 或 ')
    : (p.zoneFirst ? '区域优先 · ' : '') + p.windows.map(w => w.join('–')).join(' 或 ') +
      ' · ' + p.courts.join(' › ') + ' · ' + p.courtsNeeded + ' 块';
  const reason = e.resolution === 'refund-check' ? '退款结果未能完整核实，请先核对原单，勿重复申请退款。'
    : e.payment === 'unknown' && !e.resolution ? '支付结果未知，请先核对原单和扣款，勿重复支付。'
    : e.actual && e.actual.courts.length !== p.courtsNeeded ? '实订块数与目标不同，不沿用当次的回退安排。' : reasons[e.reason];
  return {
    id: e.id, date: e.date, mode: modes[e.mode], target, status: status(e), reason, pending: pending(e),
    actual: e.actual, reusable: allowUse && canReference(e), evidence: evidence[e.evidence],
    recordedAt: formatMs(e.recordedAt, tz), verifiedAt: formatMs(e.verifiedAt, tz),
  };
};

type Query = { kind: 'view' | 'summary' | 'last' | 'booked' | 'reuse' | 'clarify'; weekday?: number; weekend?: boolean;
  dates?: string[]; count?: number; proposedDate?: string; message?: string; restrict?: boolean };

/** 只识别订场经历。当前试算命中、任务列表、查实时订单仍由原入口处理。 */
export function episodeCommand(message: string, config: AgentConfig, now = Date.now()): Query | undefined {
  const text = plain(message).replace(/\s/g, '').replace(/[。!?]+$/, '');
  const history = /(?:订场|预约|抢场)(?:经历|历史)|历史(?:订场|预约)|经历记录/.test(text);
  const marker = /上一次|上次|上回|上周|最近|以前|之前|过往/.test(text);
  const booked = /订到|订了|订的|订过|实订|抢到|抢的|成交/.test(text);
  const receipt = /(?:支付|付款|退款|扣款|建单|关单)(?:成功|完成|到账)?(?:了?吗|了?没[有]?|状态|结果)$/.test(text);
  const vague = /(?:按|照|跟|和)(?:照)?(?:上次|上回|上一次)(?:来|一样)?$/.test(text);
  if (!history && !(marker && (booked || receipt || vague || /订场|预约|没抢|抢场|捡漏|没订|哪[几一两二三四]|那[几一两二三四1-4]块|那样|失败|没成功/.test(text))) &&
      !/^(?:开启|打开|关闭|关掉|停止)(?:订场|预约)?记录$/.test(text)) return;
  if (!history && !booked && /刚才|(?:上次|上回)(?:试算|选中|命中)/.test(text)) return;

  const ambiguous = /[“”‘’「」"'‘’]|假设|举例|如果我说|他说|解释一下|以后|今后|偏好|习惯/.test(text);
  const restricted = /不要|排除|别(?:再)?(?:订|下单|挂|抢)|不订|不下单|先停|暂停|只查|只看|不用|不按|改成|改为|换成|改到|只要|上限|预算|原价|卡价|元|扣卡|授权|极速|挂任务|[ABV](?:区|\d)/i.test(text) ||
    (!receipt && /支付|建单|退款/.test(text));
  const clarify = (restrict = false): Query => ({ kind:'clarify', restrict,
    message:'请分开说明本次要求和历史查询。可说“查看订场经历”或“刚才试算的场地”。' });
  if (restricted || ambiguous) return clarify(restricted && !/[“”‘’「」"']|假设|如果我说|他说/.test(text));
  if (!booked && (vague || /那[一二两三四几1-4]块/.test(text))) return clarify();
  if (/开启|关掉|关闭|停止|清空|删除|忘掉|打开.*记录/.test(text))
    return { kind: 'view', message: '请在经历面板核对后确认，当前设置还没有改变。' };

  const why = /为什么|为啥|没抢|没订|失败|原因|没成功/.test(text);
  const reuse = /按(?:照)?(?:上|之前|历史)|照上|参考|沿用|跟上|还要|还订|就订|再订|同样|一样|再查|再试算|这次也/.test(text);
  const query: Query = { kind: /几次|共同|统计|规律/.test(text) ? 'summary' : why ? 'last' : reuse ? 'reuse'
    : booked ? 'booked' : /最近/.test(text) ? 'summary' : marker ? 'last' : 'view' };
  const previousDay = /(?:上次|上回|上一次)(?:在|的)?(?:周|星期)([一二三四五六日天末])|上周([一二三四五六日天末])/;
  const old = text.match(previousDay);
  const day = old?.[1] ?? old?.[2] ?? (query.kind !== 'reuse' && text.match(/周([一二三四五六日天末])/)?.[1]);
  if (day === '末') query.weekend = true;
  else if (day) query.weekday = '日一二三四五六'.indexOf(day.replace('天','日'));
  if (old?.[2]) {
    const today = dateFromMs(now, config.release.tzOffset);
    const monday = addDays(today, -((new Date(today).getUTCDay() + 6) % 7) - 7);
    query.dates = query.weekend ? [addDays(monday,5), addDays(monday,6)] : [addDays(monday,(query.weekday! + 6) % 7)];
  }
  if (query.kind === 'reuse') {
    const count = text.match(/(?:订的|订到的|实订的)(?:那)?([一二两三四1-4])块/);
    if (count) query.count = numberOf(count[1]);
    if (/\d{1,2}[:点时]|[一二两三四五六七八九十]点|[一二两三四1-4]块|换场|换馆|上午|下午|晚上/.test(text.replace(count?.[0] ?? '', ''))) return clarify(true);
    const target = text.replace(previousDay,'');
    const day = readRequest([{ role:'user', content:target }], config, now).said.date;
    if (day && !day.pick && day.options?.length === 1 && validDate(day.options[0])) query.proposedDate = day.options[0];
  } else {
    const date = text.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    if (date) query.dates = [date];
  }
  return query;
}

type Context = { session: string; scope: string; profile: string; context?: string; tz: string };
type Ticket = Pick<Context, 'profile' | 'scope' | 'context'> & { version:string; revision:string; until:number };
const stale = '经历或本次条件已变化，原确认已失效，请重新读取。';
const invalid = '经历请求无效，请重新核对。';

export function createEpisodeHistory(store: ReturnType<typeof createEpisodeStore>, now = () => Date.now()) {
  const tickets = new Map<string, Ticket>();

  function view(ctx: Context, query?: Query) {
    const data = store.get(ctx.profile);
    const items = data.entries.map(e => describe(e, ctx.tz, !!ctx.context));
    const matches = data.entries.filter(e => (!query?.weekend || isWeekend(e.date)) &&
      (query?.weekday === undefined || new Date(e.date).getUTCDay() === query.weekday) && (!query?.dates || query.dates.includes(e.date)));
    let message = query?.message;
    let selected: string | undefined;
    if (query && query.kind !== 'view' && query.kind !== 'clarify') {
      if (query.kind === 'summary' && matches.length) {
        const paid = matches.filter(e => e.payment === 'paid' && !e.resolution);
        const common = [...new Set(paid.flatMap(e => e.actual!.courts))].filter(c => paid.every(e => e.actual!.courts.includes(c)));
        message = '匹配 ' + matches.length + ' 次，确认支付且无退款记录 ' + paid.length + ' 次，结果待核对 ' +
          matches.filter(pending).length + ' 次。' + (paid.length > 1 && common.length ? '这些实订都含 ' + common.join('、') + '。' : '');
      } else {
        const found = query.kind === 'booked' || query.kind === 'reuse' ? matches.find(e => e.actual && (!query.count || e.actual.courts.length === query.count)) : matches[0];
        if (!found) message = '没有匹配的订场经历，未读取旧订单。';
        else {
          selected = found.id;
          const item = items.find(i => i.id === selected)!;
          message = item.date + ' · ' + item.status + '。' + (item.actual ? '实订 ' + item.actual.courts.join('、') +
            ' ' + item.actual.window.join('–') + '。' : '') + item.reason;
          if (query.kind === 'reuse') message += item.reusable ? '请核对本次日期和实订场次，确认后仅重新试算。' : '这条记录不能用于重新试算。';
        }
      }
    }
    if (store.missed(ctx.profile)) message = '部分经历未能保存，以下记录可能不完整。' + (message ?? '');
    const version = randomUUID();
    for (const [key, ticket] of tickets) if (ticket.until <= now()) tickets.delete(key);
    tickets.delete(ctx.session);
    if (tickets.size >= 100) tickets.delete(tickets.keys().next().value!);
    tickets.set(ctx.session, { version, scope: ctx.scope, profile: ctx.profile, context: ctx.context,
      revision: data.revision, until: now() + 5 * 60_000 });
    return { enabled: data.enabled, version, items, message, selected, proposedDate: selected ? query?.proposedDate : undefined };
  }

  function request(ctx: Context, { action, version, confirmed, ...fields }: Record<string, unknown>) {
    const ticket = tickets.get(ctx.session);
    if (!ticket || ticket.version !== version || ticket.scope !== ctx.scope || ticket.profile !== ctx.profile ||
        ticket.until <= now() || ticket.context !== ctx.context) throw new Error(stale);
    tickets.delete(ctx.session);
    if (confirmed !== true) throw new Error(invalid);
    const keys = Object.keys(fields);
    if (action === 'reuse') {
      if (keys.length !== 2 || typeof fields.id !== 'string' || !validDate(fields.date) || !ticket.context) throw new Error(invalid);
      const data = store.get(ctx.profile);
      if (data.revision !== ticket.revision) throw new Error(stale);
      const item = data.entries.find(e => e.id === fields.id);
      if (!item?.actual || !canReference(item)) throw new Error('该经历没有可安全参考的实订场次。');
      return { reuse: { date:fields.date, window:item.actual.window, courts:item.actual.courts, context:ticket.context } };
    }
    if (action !== 'enable' && action !== 'disable' && action !== 'clear' && action !== 'forget') throw new Error(invalid);
    if (action === 'forget' ? keys.length !== 1 || typeof fields.id !== 'string' : keys.length !== 0) throw new Error(invalid);
    store.manage(ctx.profile, ticket.revision, action, confirmed, fields.id as string | undefined);
    return view(ctx);
  }
  return { view, request, discard: (session: string) => tickets.delete(session) };
}
