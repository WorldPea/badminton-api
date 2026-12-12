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
  /** 单场任务按 B 区、A 区依次遍历，区内仍按时段再按场地 */
  zoneFirst?: boolean;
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
    row.overdue !== true &&
    row.inSell === 'AVALIABLE_FOR_SALE' &&
    !row.curUserOrder
  );
}

/**
 * 开售前也算「能抢」的格子：库存 1、没锁、不是本人订单，**不看 inSell**。
 * 开售前 inSell 恒为 NO_AVALIABLE_FOR_SALE，isBookable 恒为 false；库存已是 0 的格子（被内部占用）开售后也订不到，直接剔除。
 */
export function isPreSellable(row: MatrixRow): boolean {
  return row.inventory === 1 && row.lock !== true && row.overdue !== true && !row.curUserOrder;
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
  if (!(from < to)) return null;
  const rows = court.rowList
    .filter((r) => bookable(r) && toMinutes(r.startTime) >= from && toMinutes(r.endTime) <= to)
    .sort((a, b) => toMinutes(a.startTime) - toMinutes(b.startTime));

  const picked: Cell[] = [];
  let cursor = from;
  while (cursor < to) {
    const next = rows.find((r) => toMinutes(r.startTime) === cursor);
    if (!next || toMinutes(next.endTime) <= cursor) return null;
    if (!next.reserveId || picked.some((c) => c.reserveId === next.reserveId)) return null;
    if (!Number.isSafeInteger(next.price) || next.price <= 0) return null;
    picked.push(cellOf(court.name, next));
    cursor = toMinutes(next.endTime);
  }
  return cursor === to ? picked : null;
}

/** 备单和轮询使用相同顺位，仅开放状态的判断不同。 */
export function* courtCandidates(
  records: MatrixCourt[],
  plan: Plan,
  bookable: (row: MatrixRow) => boolean = isBookable,
): Generator<CourtPlan & { window: [string, string] }> {
  const byName = new Map(records.map((c) => [c.name, c]));
  const names = [...new Set(plan.courts)];
  const zoneFirst = plan.zoneFirst && plan.courtsNeeded === 1;
  const groups = zoneFirst
    ? [names.filter((n) => /^B[2-7]$/.test(n)), names.filter((n) => /^A[2-7]$/.test(n))]
    : [names];
  const windows = new Map(plan.windows.map((w) => [w.join('-'), w]));
  for (const group of groups) {
    for (const window of windows.values()) {
      if (zoneFirst) {
        if (window.length !== 2 || !window.every((t) => /^([01]\d|2[0-3]):00$/.test(t))) continue;
        if (toMinutes(window[1]) - toMinutes(window[0]) !== 120) continue;
      }
      for (const name of group) {
        const court = byName.get(name);
        if (!court) continue;
        const cells = tileCourt(court, window, bookable);
        if (!cells) continue;
        if (zoneFirst && cells.length > 1 && cells.some((c) => toMinutes(c.endTime) - toMinutes(c.startTime) !== 60)) continue;
        yield { window, court: name, cells };
      }
    }
  }
}

export function select(records: MatrixCourt[], plan: Plan, maxPrice = Number.MAX_SAFE_INTEGER): Selection | null {
  let current: [string, string] | undefined;
  const plans: CourtPlan[] = [];
  for (const { window, court, cells } of courtCandidates(records, plan)) {
    if (current !== window) plans.length = 0;
    current = window;
    if (plan.courtsNeeded === 1 && cells.reduce((sum, c) => sum + c.price, 0) > maxPrice) continue;
    plans.push({ court, cells });
    if (plans.length !== plan.courtsNeeded) continue;
    const all = plans.flatMap((p) => p.cells);
    return {
      window,
      plans,
      totalPrice: all.reduce((sum, c) => sum + c.price, 0),
      hours: all.reduce((sum, c) => sum + (toMinutes(c.endTime) - toMinutes(c.startTime)) / 60, 0),
    };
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
