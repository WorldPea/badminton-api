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

export type BookingChoice = {
  window: [string, string];
  courts: string[];
};

export type Plan = {
  /** 按优先级排列的时段窗口，如 [['10:00','12:00'], ['14:00','16:00']] */
  windows: [string, string][];
  /** 按优先级排列的场地名 */
  courts: string[];
  /** 每个窗口要凑够几块场 */
  courtsNeeded: number;
  /** 周末任务优先 B 区，区内仍按时段再按场地 */
  zoneFirst?: boolean;
  /** 已明确授权双场优先，凑不齐时允许订一块。 */
  allowSingleFallback?: boolean;
  /** 首个时段的单场也优先于其他时段的双场。 */
  preferFirstWindow?: boolean;
  /** 一项代表一张完整订单；提供后禁止按窗口与场地自由组合。 */
  choices?: BookingChoice[];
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
  if (zoneFirst && plan.allowSingleFallback && names.includes('B1') &&
      plan.windows.length === 1 && plan.windows[0].join('-') === '20:00-22:00') {
    groups.push(['B1']);
  }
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

export function isFlexPlan(plan: Plan): boolean {
  return plan.choices === undefined && plan.zoneFirst === true && plan.courtsNeeded === 2 && plan.allowSingleFallback === true;
}

export function selectionFromPlans(window: [string, string], plans: CourtPlan[]): Selection {
  const cells = plans.flatMap(p => p.cells);
  return {
    window, plans,
    totalPrice: cells.reduce((sum, c) => sum + c.price, 0),
    hours: cells.reduce((sum, c) => sum + (toMinutes(c.endTime) - toMinutes(c.startTime)) / 60, 0),
  };
}

/** 总限额对应四场时；每块场地按实际连续时长分配原价上限。 */
function validSelection(selection: Selection, maxPrice: number, allowFourHours: boolean): boolean {
  const { window, plans } = selection;
  if (!Number.isSafeInteger(maxPrice) || maxPrice <= 0 || plans.length < 1 || plans.length > 2) return false;
  if (window.length !== 2 || !window.every(t => /^([01]\d|2[0-3]):00$/.test(t))) return false;
  const duration = toMinutes(window[1]) - toMinutes(window[0]);
  if (duration !== 120 && !(allowFourHours && duration === 240 && plans.length === 1)) return false;
  const ids = new Set<string>();
  const names = new Set<string>();
  let total = 0;
  for (const { court, cells } of plans) {
    const eveningB1 = court === 'B1' && window[0] === '20:00' && window[1] === '22:00';
    if ((!/^[AB][2-7]$/.test(court) && !eveningB1) || names.has(court) || !cells.length || cells.length > duration / 60) return false;
    names.add(court);
    let price = 0;
    let cursor = window[0];
    for (const c of cells) {
      if (c.court !== court || c.startTime !== cursor || !c.reserveId || ids.has(c.reserveId) ||
          !/^([01]\d|2[0-3]):00$/.test(c.endTime) || ![60, 120, duration].includes(toMinutes(c.endTime) - toMinutes(cursor)) ||
          !Number.isSafeInteger(c.price) || c.price <= 0) return false;
      cursor = c.endTime;
      ids.add(c.reserveId);
      price += c.price;
    }
    if (cursor !== window[1] || price > (duration === 240 ? maxPrice : maxPrice / 2)) return false;
    total += price;
  }
  return total === selection.totalPrice && selection.hours === plans.length * duration / 60;
}

export function validFlexSelection(selection: Selection, maxPrice: number): boolean {
  return validSelection(selection, maxPrice, false);
}

export function validChoiceSelection(selection: Selection, choices: BookingChoice[], maxPrice: number): boolean {
  const { window, plans } = selection;
  if (!validSelection(selection, maxPrice, true) || !window.every(t => /^1[02468]:00$/.test(t))) return false;
  return choices.some(c => c.window[0] === window[0] && c.window[1] === window[1] &&
    c.courts.length === plans.length && plans.every((p, i) => p.court === c.courts[i]));
}

export function choiceSelections(
  records: MatrixCourt[],
  plan: Plan,
  maxPrice: number,
  bookable: (row: MatrixRow) => boolean = isBookable,
): Selection[] {
  if (!plan.choices?.length) return [];
  const byName = new Map<string, MatrixCourt>();
  for (const court of records) {
    if (!plan.courts.includes(court.name)) continue;
    if (byName.has(court.name)) return [];
    byName.set(court.name, court);
  }
  if (plan.courts.some(name => !byName.has(name))) return [];
  const results: Selection[] = [];
  for (const choice of plan.choices) {
    const { window, courts } = choice;
    if (!plan.windows.some(([start, end]) => start === window[0] && end === window[1])) continue;
    const plans: CourtPlan[] = [];
    for (const name of courts) {
      const record = byName.get(name);
      const cells = record && tileCourt(record, window, bookable);
      if (!cells) break;
      plans.push({ court: name, cells });
    }
    if (plans.length !== courts.length) continue;
    const selection = selectionFromPlans(window, plans);
    if (validChoiceSelection(selection, [choice], maxPrice)) results.push(selection);
  }
  return results;
}

/** 每个时段只保留最高顺位的一对。默认双场优先，按 B+B、B+A、A+A 分组。 */
export function flexSelections(
  records: MatrixCourt[],
  plan: Plan,
  maxPrice: number,
  bookable: (row: MatrixRow) => boolean = isBookable,
): Selection[] {
  if (!isFlexPlan(plan) || plan.courts.some(name => records.filter(c => c.name === name).length !== 1)) return [];
  const singles: Selection[] = [];
  const byWindow = new Map(plan.windows.map(window => [window.join('-'), { window, plans: [] as CourtPlan[] }]));
  const ids = new Set<string>();
  for (const { window, court, cells } of courtCandidates(records, { ...plan, courtsNeeded: 1 }, bookable)) {
    const option = selectionFromPlans(window, [{ court, cells }]);
    if (!validFlexSelection(option, maxPrice)) continue;
    for (const cell of cells) {
      if (ids.has(cell.reserveId)) return [];
      ids.add(cell.reserveId);
    }
    singles.push(option);
    byWindow.get(window.join('-'))!.plans.push(option.plans[0]);
  }
  if (plan.preferFirstWindow && plan.windows.length) {
    const first = byWindow.get(plan.windows[0].join('-'))!;
    if (first.plans.length) return [selectionFromPlans(first.window, first.plans.slice(0, 2))];
  }
  const groups: Selection[][] = [[], [], []];
  for (const { window, plans } of byWindow.values()) {
    const pair = plans.slice(0, 2);
    if (pair.length === 2) {
      groups[pair.filter(p => p.court.startsWith('A')).length].push(selectionFromPlans(window, pair));
    }
  }
  const pairs = groups.flat();
  return pairs.length ? pairs : singles;
}

export function select(records: MatrixCourt[], plan: Plan, maxPrice = Number.MAX_SAFE_INTEGER): Selection | null {
  if (plan.choices !== undefined) return choiceSelections(records, plan, maxPrice)[0] ?? null;
  if (isFlexPlan(plan)) return flexSelections(records, plan, maxPrice)[0] ?? null;
  let current: [string, string] | undefined;
  const plans: CourtPlan[] = [];
  for (const { window, court, cells } of courtCandidates(records, plan)) {
    if (current !== window) plans.length = 0;
    current = window;
    if (plan.courtsNeeded === 1 && cells.reduce((sum, c) => sum + c.price, 0) > maxPrice) continue;
    plans.push({ court, cells });
    if (plans.length !== plan.courtsNeeded) continue;
    return selectionFromPlans(window, plans);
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
        inventory: row.inventory === 1 || row.inventory === 0 ? row.inventory : null,
        locked: row.lock === true,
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
