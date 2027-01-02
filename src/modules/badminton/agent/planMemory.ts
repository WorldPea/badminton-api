import { plain } from './preferences.ts';
import { resolvePlan, type SavedPlan } from './planUpdate.ts';

const modes = { preview: '只试算', book: '立即订场', watch: '捡漏', release: '定时抢场', conditional: '按库存判断' };

/** 只识别完整的本地指令。引述、假设以及附带改口的消息仍要逐项核对。 */
export function memoryCommand(message: string) {
  const text = plain(message).replace(/\s/g, '').replace(/^[请帮我]+/, '');
  if (/^(?:现在|当前|这次|目前)?(?:记住了哪些条件|记了什么|有哪些条件|(?:的)?(?:订场)?条件(?:是什么|有哪些|是哪些)|查看(?:当前|这次)?(?:订场)?条件)[?。!]*$/.test(text)) return 'show';
  if (/^(?:刚才|刚刚|上一步|最近)?(?:改|修改|变更)了(?:什么|哪些条件|哪些)[?。!]*$/.test(text)) return 'changes';
  if (/^(?:清空|清除|忘掉)(?:这次|本次|当前|本轮)(?:的)?(?:订场)?(?:条件|需求|方案)[。!]*$/.test(text)) return 'clear';
  if (/^(?:再查(?:一下|一次|查)|重新(?:查询|查场|试算)|按(?:当前|最新)条件(?:重查|试算))[吧。!]*$/.test(text)) return 'preview';
}

/** 只投影已核对的条件，绝不拼接用户或模型原文、库存及报价。 */
export function conditionFields(saved: SavedPlan | undefined, waitWindow = false, waitPrice = false) {
  const fields: Record<string, string> = {};
  if (!saved) return fields;
  const p = resolvePlan(saved);
  if (p.date) fields.日期 = p.date;
  if (waitWindow) fields.时段 = '时段待确认';
  else if (p.window || p.windows) fields.时段 = (p.windows ?? [p.window!]).map(w => w.join('–')).join(' 或 ');
  if (p.courts?.length) fields.场地 = p.courts.join(' › ');
  if (p.excludeCourts?.length) fields.排除 = '排除 ' + p.excludeCourts.join('、');
  if (p.courtsNeeded) fields.块数 = p.courtsNeeded + ' 块';
  if (waitPrice) fields.原价上限 = '原价上限待确认';
  else if (p.maxPrice !== undefined) fields.原价上限 = '原价上限 ' + p.maxPrice + ' 元';
  if (p.cardMaxYuan !== undefined) fields.卡价 = '本次整单卡价' + (p.cardStrict ? '低于 ' : '不超过 ') + p.cardMaxYuan + ' 元';
  else if (p.needQuote) fields.卡价 = '本次询卡价';
  if (p.mode === 'conditional') {
    fields.操作 = [p.ifAvailable === 'book' && '够就订',
      p.ifInsufficient === 'watch' && (p.shortBy ? '恰好差 ' + p.shortBy + ' 块才捡漏' : '不够就捡漏'),
      p.ifNotOnSale === 'release' && '未开售就定时抢'].filter(Boolean).join('，') || modes.preview;
  } else if (p.mode) fields.操作 = modes[p.mode];
  if (p.mode === 'watch' || p.ifInsufficient === 'watch') {
    if (p.until) fields.截止 = '盯到 ' + p.until.replace('T', ' ');
    if (p.intervalSeconds) fields.间隔 = '间隔 ' + p.intervalSeconds + ' 秒';
  }
  if (p.mode === 'release' || p.ifNotOnSale === 'release') {
    if (p.daysBefore !== undefined) fields.提前天数 = '提前 ' + p.daysBefore + ' 天';
    if (p.at) fields.开抢 = p.at + ' 开抢';
  }
  if (p.usePreferences && saved.defaults) fields.习惯 = '已启用常用条件';
  if (saved.reviewNote) fields.核对提示 = saved.reviewNote;
  return fields;
}
