import { type BalanceKey, productLocations } from './balances';
import type { BinRow, UUID, ZoneType } from './types';

/**
 * Підказки для розміщення (ТЗ, «Розміщення», крок 2): комірки, де товар уже лежить,
 * і порожні комірки поруч із ними. Лише підказка: перевірок цільової комірки тут немає.
 */

/** Комірка з розташуванням у плані складу (як її віддає pull_changes). */
export interface PlacedBin extends BinRow {
  level?: number | null;
  position?: number | null;
}

export interface RackPlace {
  id: UUID;
  x: number;
  y: number;
  code?: string;
}

export interface PutawayInput {
  productId: UUID;
  warehouseId: UUID;
  bins: PlacedBin[];
  racks: ReadonlyMap<UUID, RackPlace>;
  zoneTypeOf: (zoneId: UUID) => ZoneType | undefined;
  /** Знімок + черга. */
  balances: ReadonlyMap<BalanceKey, number>;
  limit?: number;
}

export interface PutawayHints {
  withProduct: Array<{ bin: PlacedBin; qty: number }>;
  emptyNearby: PlacedBin[];
}

export const PUTAWAY_HINT_LIMIT = 3;

/**
 * Відстань між комірками в умовних метрах: між стелажами — за координатами плану,
 * усередині стелажа — сусідні позиції ближчі за сусідні рівні (верхні рівні незручніші).
 */
export function binDistance(a: PlacedBin, b: PlacedBin, racks: ReadonlyMap<UUID, RackPlace>): number {
  const ra = a.rack_id ? racks.get(a.rack_id) : undefined;
  const rb = b.rack_id ? racks.get(b.rack_id) : undefined;
  if (!ra || !rb) return FAR;
  const between = Math.hypot(Number(ra.x) - Number(rb.x), Number(ra.y) - Number(rb.y));
  const pos = Math.abs((a.position ?? 0) - (b.position ?? 0));
  const lvl = Math.abs((a.level ?? 0) - (b.level ?? 0));
  return between + 0.5 * pos + 1 * lvl;
}

/** Комірки поза стелажами (підлога, службові) — «далеко», але порівнювані. */
const FAR = 1e6;

const byCode = (a: PlacedBin, b: PlacedBin) => a.code.localeCompare(b.code, 'uk', { numeric: true });

export function putawayHints(input: PutawayInput): PutawayHints {
  const limit = input.limit ?? PUTAWAY_HINT_LIMIT;
  const storage = input.bins.filter(
    (b) => b.warehouse_id === input.warehouseId && b.is_active && input.zoneTypeOf(b.zone_id) === 'storage',
  );
  const storageById = new Map(storage.map((b) => [b.id, b]));

  const withProduct = productLocations(input.balances, input.productId)
    .filter((l) => l.qty > 0 && storageById.has(l.bin_id))
    .map((l) => ({ bin: storageById.get(l.bin_id)!, qty: l.qty }))
    .sort((a, b) => b.qty - a.qty || byCode(a.bin, b.bin));

  // Порожня — жодного ненульового залишку (від'ємний означає відкриту розбіжність, туди не радимо).
  // Один прохід по залишках: перевірка кожної комірки окремо була б O(комірок × залишків).
  const occupied = new Set<UUID>();
  for (const [key, qty] of input.balances) if (qty !== 0) occupied.add(key.slice(key.indexOf('|') + 1));
  const empty = storage.filter((b) => !occupied.has(b.id));
  const anchors = withProduct.map((w) => w.bin);
  const score = (b: PlacedBin) =>
    anchors.length === 0 ? 0 : Math.min(...anchors.map((a) => binDistance(a, b, input.racks)));
  const emptyNearby = empty
    .map((b) => ({ b, d: score(b) }))
    .sort((x, y) => x.d - y.d || (x.b.level ?? 0) - (y.b.level ?? 0) || byCode(x.b, y.b))
    .slice(0, limit)
    .map((x) => x.b);

  return { withProduct: withProduct.slice(0, limit), emptyNearby };
}
