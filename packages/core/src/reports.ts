// Зведені звіти адмінки: чисті функції над рядками з бази (сервер лише віддає дані за RLS).
import type { UUID } from './types';

export interface StockRow {
  product_id: UUID;
  bin_id: UUID;
  qty: number;
  reserved: number;
}

export interface ProductStock {
  product_id: UUID;
  qty: number;
  reserved: number;
  available: number;
  /** Комірки з ненульовим залишком, більші спершу. */
  bins: Array<{ bin_id: UUID; qty: number; reserved: number }>;
}

/** Залишки складу по товарах: сума по комірках, резерв і доступне. Нульові рядки пропускаються. */
export function stockByProduct(rows: Iterable<StockRow>): ProductStock[] {
  const map = new Map<UUID, ProductStock>();
  for (const r of rows) {
    if (r.qty === 0 && r.reserved === 0) continue;
    let p = map.get(r.product_id);
    if (!p) {
      p = { product_id: r.product_id, qty: 0, reserved: 0, available: 0, bins: [] };
      map.set(r.product_id, p);
    }
    p.qty += r.qty;
    p.reserved += r.reserved;
    p.available = p.qty - p.reserved;
    p.bins.push({ bin_id: r.bin_id, qty: r.qty, reserved: r.reserved });
  }
  for (const p of map.values()) p.bins.sort((a, b) => b.qty - a.qty);
  return [...map.values()];
}

export interface JournalMovement {
  product_id: UUID;
  from_warehouse_id: UUID | null;
  to_warehouse_id: UUID | null;
  qty_base: number;
}

export interface Turnover {
  product_id: UUID;
  /** Надійшло на склад: ззовні або з іншого складу. */
  incoming: number;
  /** Пішло зі складу: списання, відвантаження, на інший склад. */
  outgoing: number;
  /** Переміщення всередині складу (кількість одиниць). */
  internal: number;
}

/** Оборот складу за період по товарах із журналу рухів. */
export function turnoverByProduct(moves: Iterable<JournalMovement>, warehouseId: UUID): Turnover[] {
  const map = new Map<UUID, Turnover>();
  for (const m of moves) {
    const from = m.from_warehouse_id === warehouseId;
    const to = m.to_warehouse_id === warehouseId;
    if (!from && !to) continue;
    let t = map.get(m.product_id);
    if (!t) {
      t = { product_id: m.product_id, incoming: 0, outgoing: 0, internal: 0 };
      map.set(m.product_id, t);
    }
    if (from && to) t.internal += m.qty_base;
    else if (to) t.incoming += m.qty_base;
    else t.outgoing += m.qty_base;
  }
  return [...map.values()];
}

/** Межа розбіжності годинника пристрою, після якої завідувач бачить попередження (ТЗ: 5 хвилин). */
export const DEVICE_CLOCK_LIMIT_MS = 5 * 60 * 1000;

export function clockSkewText(ms: number | null): string {
  if (ms === null) return '—';
  const abs = Math.abs(ms);
  const sign = ms > 0 ? 'поспішає на' : 'відстає на';
  if (abs < 1000) return 'точний';
  if (abs < 60_000) return `${sign} ${Math.round(abs / 1000)} с`;
  if (abs < 3_600_000) return `${sign} ${Math.round(abs / 60_000)} хв`;
  if (abs < 86_400_000) return `${sign} ${Math.round(abs / 3_600_000)} год`;
  return `${sign} ${Math.round(abs / 86_400_000)} дн`;
}
