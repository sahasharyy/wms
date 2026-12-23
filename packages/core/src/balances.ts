import type { OutboxEntry } from './outbox';
import type { MovementRecord, UUID } from './types';

export type BalanceKey = string;
export const balanceKey = (productId: UUID, binId: UUID): BalanceKey => `${productId}|${binId}`;

type MovementLike = Pick<MovementRecord, 'product_id' | 'from_bin_id' | 'to_bin_id' | 'qty_base'>;

export function applyMovements(base: ReadonlyMap<BalanceKey, number>, movements: Iterable<MovementLike>): Map<BalanceKey, number> {
  const out = new Map(base);
  for (const m of movements) {
    if (m.from_bin_id) {
      const k = balanceKey(m.product_id, m.from_bin_id);
      out.set(k, (out.get(k) ?? 0) - m.qty_base);
    }
    if (m.to_bin_id) {
      const k = balanceKey(m.product_id, m.to_bin_id);
      out.set(k, (out.get(k) ?? 0) + m.qty_base);
    }
  }
  return out;
}

/**
 * Залишок на екрані телефона = знімок із сервера + рухи з черги, яких у знімку ще немає:
 * невідправлені та прийняті сервером, але з server_seq більшим за курсор знімка.
 * Відхилені сервером рухи не враховуються.
 */
export function localBalances(
  snapshot: ReadonlyMap<BalanceKey, number>,
  snapshotCursor: number,
  outbox: Iterable<OutboxEntry>,
): Map<BalanceKey, number> {
  return applyMovements(snapshot, unsyncedMovements(outbox, snapshotCursor));
}

/** Власні рухи телефона, яких у знімку з сервера ще немає: не відправлені або відправлені після курсора. */
export function unsyncedMovements(outbox: Iterable<OutboxEntry>, snapshotCursor: number): MovementRecord[] {
  const out: MovementRecord[] = [];
  for (const e of outbox) {
    if (e.kind !== 'movement') continue;
    if (e.state === 'pending' || (e.state === 'sent' && (e.server_seq ?? Infinity) > snapshotCursor)) out.push(e.record);
  }
  return out;
}

/** Вміст комірки: товари з ненульовим залишком. */
export function binContents(balances: ReadonlyMap<BalanceKey, number>, binId: UUID): Array<{ product_id: UUID; qty: number }> {
  const out: Array<{ product_id: UUID; qty: number }> = [];
  for (const [k, qty] of balances) {
    const [productId, bin] = k.split('|') as [UUID, UUID];
    if (bin === binId && qty !== 0) out.push({ product_id: productId, qty });
  }
  return out;
}

/** Де лежить товар: комірки з ненульовим залишком. */
export function productLocations(balances: ReadonlyMap<BalanceKey, number>, productId: UUID): Array<{ bin_id: UUID; qty: number }> {
  const out: Array<{ bin_id: UUID; qty: number }> = [];
  for (const [k, qty] of balances) {
    const [product, binId] = k.split('|') as [UUID, UUID];
    if (product === productId && qty !== 0) out.push({ bin_id: binId, qty });
  }
  return out;
}
