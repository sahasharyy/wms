import type { DocumentType, MovementRecord, UUID, ZoneType } from './types';

type MovementLike = Pick<
  MovementRecord,
  'id' | 'product_id' | 'from_bin_id' | 'to_bin_id' | 'qty_base' | 'document_id' | 'reverses_movement_id'
>;

export type LineStatus = 'pending' | 'partial' | 'complete' | 'over' | 'unplanned';

export interface ProductProgress {
  product_id: UUID;
  expected: number | null;
  done: number;
  status: LineStatus;
}

/**
 * Виконання документа з журналу рухів — та сама логіка, що у view document_progress на сервері.
 * TODO(етап 3): на телефоні зараз видно лише власні рухи з черги; виконання іншими
 * комірниками треба віддавати з сервера в pull_changes (агрегат document_progress).
 * Зворотний рух віднімає кількість, якщо скасований рух рахувався.
 */
export function documentProgress(
  docId: UUID,
  docType: DocumentType,
  lines: Array<{ product_id: UUID; qty_expected: number | null }>,
  movements: Iterable<MovementLike>,
  zoneTypeOfBin: (binId: UUID) => ZoneType | undefined,
): ProductProgress[] {
  const all = [...movements];
  const byId = new Map(all.map((m) => [m.id, m]));

  const counts = (from: UUID | null, to: UUID | null): boolean => {
    switch (docType) {
      case 'receipt':
        return from === null;
      case 'shipment':
        return to !== null && zoneTypeOfBin(to) === 'shipping';
      case 'transfer':
        return to !== null;
      case 'inter_transfer':
        return to !== null && zoneTypeOfBin(to) === 'transit';
      case 'adjustment':
        return true;
      default:
        return false;
    }
  };

  const done = new Map<UUID, number>();
  for (const m of all) {
    if (m.document_id !== docId) continue;
    const orig = m.reverses_movement_id ? byId.get(m.reverses_movement_id) : undefined;
    if (m.reverses_movement_id && !orig) continue;
    const ref = orig ?? m;
    if (!counts(ref.from_bin_id, ref.to_bin_id)) continue;
    const sign = orig ? -1 : 1;
    done.set(m.product_id, (done.get(m.product_id) ?? 0) + sign * m.qty_base);
  }

  const expected = new Map<UUID, number | null>();
  for (const l of lines) {
    const prev = expected.get(l.product_id);
    expected.set(l.product_id, l.qty_expected === null ? (prev ?? null) : (prev ?? 0) + l.qty_expected);
  }

  const ids = new Set<UUID>([...expected.keys(), ...done.keys()]);
  return [...ids].map((product_id) => {
    const exp = expected.has(product_id) ? expected.get(product_id)! : null;
    const d = done.get(product_id) ?? 0;
    return { product_id, expected: exp, done: d, status: lineStatus(expected.has(product_id), exp, d) };
  });
}

/** Стан позиції документа: та сама шкала на телефоні й в адмінці. */
export function lineStatus(planned: boolean, expected: number | null, done: number): LineStatus {
  if (!planned) return 'unplanned';
  if (expected === null) return done > 0 ? 'partial' : 'pending';
  if (done === 0) return 'pending';
  if (done < expected) return 'partial';
  if (done === expected) return 'complete';
  return 'over';
}
