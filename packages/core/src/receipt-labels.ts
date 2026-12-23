// Скільки етикеток друкувати за документом приймання (ТЗ, «Маркування»): етикетка упаковки — на
// коробку, етикетка товару — на кожну одиницю чи індивідуальну упаковку поза коробками.
// Це лише пропозиція: завідувач править кількості перед друком.

export interface PlanPackUnit {
  id: string;
  factor: number;
  is_active: boolean;
}

export interface PlanProduct {
  id: string;
  pack_units: PlanPackUnit[];
}

export interface PlanLine {
  product_id: string;
  /** null — приймання «всліпу», кількість невідома. */
  qty_expected: number | null;
}

export interface LabelCount {
  product_id: string;
  /** null — етикетка самого товару. */
  pack_unit_id: string | null;
  count: number;
}

/** Межа однієї позиції, щоб помилкова кількість не дала тисячі аркушів. */
export const MAX_LABELS_PER_ENTRY = 1000;

/**
 * Типовий план для позиції: цілі коробки найбільшої упаковки, що вміщається в кількість, і
 * етикетки товару на залишок. Без кількості — одна етикетка товару (решту друкують за потреби).
 */
export function defaultLabelCounts(line: PlanLine, product: PlanProduct): LabelCount[] {
  const qty = line.qty_expected;
  const one = (count: number): LabelCount => ({ product_id: product.id, pack_unit_id: null, count });
  if (qty === null || qty <= 0) return [one(1)];
  const pack = product.pack_units
    .filter((u) => u.is_active && u.factor > 1 && u.factor <= qty)
    .sort((a, b) => b.factor - a.factor)[0];
  const out: LabelCount[] = [];
  let rest = qty;
  if (pack) {
    const boxes = Math.floor(qty / pack.factor);
    out.push({ product_id: product.id, pack_unit_id: pack.id, count: Math.min(boxes, MAX_LABELS_PER_ENTRY) });
    rest -= boxes * pack.factor;
  }
  if (rest > 0) out.push(one(Math.min(rest, MAX_LABELS_PER_ENTRY)));
  return out;
}

/** Розгортає кількості в послідовність (кожна етикетка окремо), пропускаючи нулі. */
export function expandLabelCounts<T>(counts: LabelCount[], item: (c: LabelCount) => T | undefined): T[] {
  const out: T[] = [];
  for (const c of counts) {
    const it = item(c);
    if (!it) continue;
    const n = Math.max(0, Math.min(Math.floor(c.count), MAX_LABELS_PER_ENTRY));
    for (let i = 0; i < n; i++) out.push(it);
  }
  return out;
}
