import type { MatrixCourt, MatrixRow } from './api.ts';

/** 选场策略：把「哪块场、哪几个整点格」从矩阵里挑出来 */

export type Cell = {
  court: string;
  startTime: string;
  endTime: string;
  price: number;
  sku: string;
  pieceId: number;
  reserveId: string;
};

export type CourtPlan = {
  court: string;
  cells: Cell[];
};

export type Plan = {
  /** 按优先级排列的时段窗口，如 [['10:00','12:00'], ['14:00','16:00']] */
  windows: [string, string][];
  /** 按优先级排列的场地名 */
  courts: string[];
  /** 每个窗口要凑够几块场 */
  courtsNeeded: number;
};

export type Selection = {
  window: [string, string];
  plans: CourtPlan[];
  totalPrice: number;
  hours: number;
};

export function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

export function isBookable(row: MatrixRow): boolean {
  return (
    row.inventory === 1 &&
    row.lock !== true &&
    row.inSell === 'AVALIABLE_FOR_SALE' &&
    !row.curUserOrder
  );
}

/**
 * 开售前也算「能抢」的格子：库存 1、没锁、不是本人订单，**不看 inSell**。
 * 开售前 inSell 恒为 NO_AVALIABLE_FOR_SALE，isBookable 恒为 false；库存已是 0 的格子（被内部占用）开售后也订不到，直接剔除。
 */
export function isPreSellable(row: MatrixRow): boolean {
  return row.inventory === 1 && row.lock !== true && !row.curUserOrder;
}

export function cellOf(court: string, row: MatrixRow): Cell {
  return {
    court,
    startTime: row.startTime,
    endTime: row.endTime,
    price: row.price,
    sku: row.commodityId,
    pieceId: row.pieceId,
    reserveId: row.reserveId,
  };
}

/**
 * 用一个场地上「可订且首尾相接」的格子铺满窗口，铺不满返回 null。
 * 兼容 1 小时格和 20:00–22:00 这种 2 小时合并格。
 */
export function tileCourt(
  court: MatrixCourt,
  window: [string, string],
  bookable: (row: MatrixRow) => boolean = isBookable,
): Cell[] | null {
  const from = toMinutes(window[0]);
  const to = toMinutes(window[1]);
  const rows = court.rowList
    .filter((r) => bookable(r) && toMinutes(r.startTime) >= from && toMinutes(r.endTime) <= to)
    .sort((a, b) => toMinutes(a.startTime) - toMinutes(b.startTime));

  const picked: Cell[] = [];
  let cursor = from;
  while (cursor < to) {
    const next = rows.find((r) => toMinutes(r.startTime) === cursor);
    if (!next) return null;
    picked.push(cellOf(court.name, next));
    cursor = toMinutes(next.endTime);
  }
  return cursor === to ? picked : null;
}

/** 按窗口优先级找第一个能凑够 courtsNeeded 块场的窗口 */
export function select(records: MatrixCourt[], plan: Plan): Selection | null {
  const byName = new Map(records.map((c) => [c.name, c]));

  for (const window of plan.windows) {
    const plans: CourtPlan[] = [];
    for (const courtName of plan.courts) {
      const court = byName.get(courtName);
      if (!court) continue;
      const cells = tileCourt(court, window);
      if (!cells) continue;
      plans.push({ court: courtName, cells });
      if (plans.length >= plan.courtsNeeded) break;
    }
    if (plans.length >= plan.courtsNeeded) {
      const cells = plans.flatMap((p) => p.cells);
      return {
        window,
        plans,
        totalPrice: cells.reduce((sum, c) => sum + c.price, 0),
        hours: cells.reduce((sum, c) => sum + (toMinutes(c.endTime) - toMinutes(c.startTime)) / 60, 0),
      };
    }
  }
  return null;
}

/** 给命令行看的可订概览：每块场在每个整点是不是可订 */
export function availabilityGrid(records: MatrixCourt[], courts?: string[]) {
  const wanted = courts?.length ? courts : records.map((c) => c.name);
  const byName = new Map(records.map((c) => [c.name, c]));
  const slots = new Set<string>();
  for (const court of records) for (const row of court.rowList) slots.add(row.startTime);
  const columns = [...slots].sort((a, b) => toMinutes(a) - toMinutes(b));

  const rows = wanted.map((name) => {
    const court = byName.get(name);
    const cells = columns.map((start) => {
      const row = court?.rowList.find((r) => r.startTime === start);
      if (!row) return null;
      return {
        bookable: isBookable(row),
        onSale: row.inSell === 'AVALIABLE_FOR_SALE',
        price: row.price,
        reserveId: row.reserveId,
        startTime: row.startTime,
        endTime: row.endTime,
      };
    });
    return { court: name, cells };
  });

  return { columns, rows };
}
