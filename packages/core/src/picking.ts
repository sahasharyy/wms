import { balanceKey, type BalanceKey } from './balances';
import type { BinRow, ReservationRow, UUID } from './types';

/**
 * Відбір за листом відбору на телефоні. Лист — це резерви документа на сервері (незібране),
 * мінус власні ще не синхронізовані рухи телефона за цим документом із тих самих комірок.
 */

/** Ключ обходу складу — той самий, що bin_route_key у базі: стелаж, рівень, позиція; поза стелажами — у кінці. */
export function pickRouteKey(rack: string | null, level: number | null | undefined, position: number | null | undefined, code: string): string {
  return `${rack ?? '~'}|${String(level ?? 0).padStart(4, '0')}|${String(position ?? 0).padStart(4, '0')}|${code}`;
}

export interface PickLine {
  bin_id: UUID;
  product_id: UUID;
  /** Ще відібрати з цієї комірки. */
  qty: number;
}

type MovementLike = { product_id: UUID; from_bin_id: UUID | null; qty_base: number; document_id?: UUID | null; reverses_movement_id?: UUID | null };

/** Незібране за документом: резерви сервера мінус власні не синхронізовані відбори; порядок — маршрут. */
export function pickLines(
  documentId: UUID,
  reservations: readonly ReservationRow[],
  unsynced: readonly MovementLike[],
  routeOf: (binId: UUID) => string,
): PickLine[] {
  const left = new Map<BalanceKey, number>();
  for (const r of reservations) {
    if (r.document_id !== documentId) continue;
    const k = balanceKey(r.product_id, r.bin_id);
    left.set(k, (left.get(k) ?? 0) + r.qty);
  }
  for (const m of unsynced) {
    if (m.document_id !== documentId || !m.from_bin_id || m.reverses_movement_id) continue;
    const k = balanceKey(m.product_id, m.from_bin_id);
    if (left.has(k)) left.set(k, left.get(k)! - m.qty_base);
  }
  const out: PickLine[] = [];
  for (const [k, qty] of left) {
    if (qty <= 0) continue;
    const [product_id, bin_id] = k.split('|') as [UUID, UUID];
    out.push({ bin_id, product_id, qty });
  }
  return out.sort((a, b) => {
    const ra = routeOf(a.bin_id);
    const rb = routeOf(b.bin_id);
    return ra < rb ? -1 : ra > rb ? 1 : a.product_id < b.product_id ? -1 : 1;
  });
}

/**
 * Нестача в комірці: де ще взяти товар. Доступне = залишок (знімок + черга) мінус резерви
 * інших документів (локальні, «станом на» останню синхронізацію). Лише зона зберігання.
 */
export function pickAlternatives(
  productId: UUID,
  excludeBinId: UUID | null,
  bins: readonly BinRow[],
  isStorage: (bin: BinRow) => boolean,
  balances: ReadonlyMap<BalanceKey, number>,
  reservations: readonly ReservationRow[],
  routeOf: (binId: UUID) => string,
): Array<{ bin: BinRow; available: number }> {
  const reserved = new Map<UUID, number>();
  for (const r of reservations) if (r.product_id === productId) reserved.set(r.bin_id, (reserved.get(r.bin_id) ?? 0) + r.qty);
  return bins
    .filter((b) => b.id !== excludeBinId && b.is_active && isStorage(b))
    .map((bin) => ({ bin, available: (balances.get(balanceKey(productId, bin.id)) ?? 0) - (reserved.get(bin.id) ?? 0) }))
    .filter((x) => x.available > 0)
    .sort((a, b) => (routeOf(a.bin.id) < routeOf(b.bin.id) ? -1 : 1));
}
