import { isBookable, select, tileCourt } from '../../../select.ts';
import type { AgentReads, BookingParams, Inventory, InventorySnapshot } from './types.ts';

/**
 * 复用原选场顺序。先确认目标窗口完整，避免把数据缺失解释成可捡漏的库存不足。
 * systemMax 是系统原价上限（分）。用户没给上限时也要遵守，否则会给出无法提交的方案。
 */
export async function inspectCourts(p: BookingParams, reads: AgentReads, systemMax: number): Promise<InventorySnapshot> {
  const records = await reads.matrix(p.date);
  const [start, end] = p.window;
  const available: string[] = [];
  let allOnSale = true;
  for (const name of p.courts) {
    const matches = records.filter(c => c.name === name);
    if (matches.length !== 1) throw new Error('场地数据不完整');
    const court = matches[0];
    const rows = court.rowList.filter(r => r.startTime < end && r.endTime > start)
      .sort((a, b) => a.startTime.localeCompare(b.startTime));
    let cursor = start;
    for (const row of rows) {
      if (row.startTime !== cursor || row.endTime <= cursor || row.curUserOrder) throw new Error('时段不完整或已有订单');
      cursor = row.endTime;
      if (row.inSell === 'NO_AVALIABLE_FOR_SALE') allOnSale = false;
      else if (row.inSell !== 'AVALIABLE_FOR_SALE' || (row.inventory !== 0 && row.inventory !== 1))
        throw new Error('场次状态不明');
    }
    if (cursor !== end) throw new Error('时段不完整');
    if (rows.every(isBookable)) {
      if (!tileCourt(court, p.window)) throw new Error('场次价格或标识不完整');
      available.push(name);
    }
  }
  const selection = select(records, { windows: [p.window], courts: p.courts, courtsNeeded: p.courtsNeeded });
  const maxPrice = Math.min(systemMax, p.maxPrice == null ? systemMax : Math.round(p.maxPrice * 100));
  const info: Inventory = {
    status: !selection ? (allOnSale ? 'insufficient' : 'notOnSale')
      : selection.totalPrice > maxPrice ? 'overBudget' : 'available',
    available, selected: selection?.plans.map(item => item.court) ?? [], totalPrice: selection?.totalPrice,
  };
  return { info, cells: selection?.plans.flatMap(item => item.cells) ?? [] };
}
