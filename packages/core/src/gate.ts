import type { MovementDraft } from './outbox';
import type { BinRow, ProductRow, UUID, ZoneType } from './types';

/**
 * Інструменти гейту 1 (ТЗ: «два телефони офлайн, 500 операцій кожен, синхронізація без втрат і дублів»):
 * генератор операцій для телефона і звірка того, що дійшло на сервер.
 */

export interface GateTargets {
  product: ProductRow;
  receivingBin: BinRow;
  storageBin: BinRow;
}

export interface GateLookup {
  rows<T>(table: 'bins' | 'products'): T[];
  zoneTypeOfBin(binId: UUID): ZoneType | undefined;
}

/** Перший активний товар за SKU, комірка приймання і перша комірка зберігання складу за кодом. */
export function pickGateTargets(lookup: GateLookup, warehouseId: UUID): GateTargets | null {
  const byCode = (a: { code: string }, b: { code: string }) => a.code.localeCompare(b.code, 'uk', { numeric: true });
  const bins = lookup.rows<BinRow>('bins').filter((b) => b.warehouse_id === warehouseId && b.is_active).sort(byCode);
  const receivingBin = bins.find((b) => lookup.zoneTypeOfBin(b.id) === 'receiving');
  const storageBin = bins.find((b) => lookup.zoneTypeOfBin(b.id) === 'storage');
  const product = lookup
    .rows<ProductRow>('products')
    .filter((p) => p.is_active)
    .sort((a, b) => a.sku.localeCompare(b.sku))[0];
  return product && receivingBin && storageBin ? { product, receivingBin, storageBin } : null;
}

/**
 * N операцій, як у звичайній роботі: парні — прихід 1 шт у зону приймання, непарні — розміщення
 * цієї штуки в комірку зберігання. Залишок ніколи не стає від'ємним, сервер приймає всі.
 */
export function gateLoadDrafts(n: number, t: GateTargets): MovementDraft[] {
  if (!Number.isInteger(n) || n <= 0) throw new RangeError(`n must be a positive integer, got ${n}`);
  return Array.from({ length: n }, (_, i) =>
    i % 2 === 0
      ? { product_id: t.product.id, from_bin_id: null, to_bin_id: t.receivingBin.id, qty_base: 1, reason: 'gate1' }
      : { product_id: t.product.id, from_bin_id: t.receivingBin.id, to_bin_id: t.storageBin.id, qty_base: 1, reason: 'gate1' },
  );
}

/** Що сервер знає про записи пристрою: прийняті рухи, перерахунки й відхилені записи. */
export interface ServerDeviceRecord {
  device_id: UUID;
  device_seq: number;
  kind: 'movement' | 'bin_count' | 'rejected';
  /** Для відхилених — код помилки. */
  error?: string;
}

export interface DeviceGateResult {
  device_id: UUID;
  /** Скільки операцій створив телефон (останній device_seq на екрані гейту). Невідомо — null. */
  expected: number | null;
  accepted: number;
  rejected: number;
  /** Номери 1..expected (або 1..max), яких на сервері немає. */
  missing: number[];
  /** Номери, що трапились на сервері більше одного разу. */
  duplicated: number[];
  /** Номери, більші за expected: сервер знає про операції, яких телефон «не створював». */
  unexpected: number[];
  rejectErrors: Record<string, number>;
  ok: boolean;
}

/** Стискає [1,2,3,7,9,10] у «1–3, 7, 9–10» для звіту. */
export function formatRanges(nums: number[]): string {
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++;
    parts.push(i === j ? String(sorted[i]) : `${sorted[i]}–${sorted[j]}`);
    i = j + 1;
  }
  return parts.join(', ');
}

/**
 * Звірка гейту: кожен device_seq від 1 до очікуваного має бути на сервері рівно один раз
 * (прийнятий або відхилений — але відхилені рахуються окремо й роблять результат не ok).
 * `expected` — devices, які перевіряються, з кількістю з екрана телефона (ключ — повний id
 * або його початок). Без `expected` перевіряються всі пристрої до їхнього максимального номера.
 */
export function gateReport(records: ServerDeviceRecord[], expected?: Record<string, number>): DeviceGateResult[] {
  const byDevice = new Map<UUID, ServerDeviceRecord[]>();
  for (const r of records) byDevice.set(r.device_id, [...(byDevice.get(r.device_id) ?? []), r]);

  const resolveExpected = (deviceId: UUID): number | null => {
    if (!expected) return null;
    for (const [k, v] of Object.entries(expected)) if (deviceId.toLowerCase().startsWith(k.toLowerCase())) return v;
    return null;
  };

  const ids = expected
    ? Object.keys(expected).map((k) => [...byDevice.keys()].find((id) => id.toLowerCase().startsWith(k.toLowerCase())) ?? k)
    : [...byDevice.keys()];

  return ids.sort().map((deviceId) => {
    const recs = byDevice.get(deviceId) ?? [];
    const exp = resolveExpected(deviceId);
    const counts = new Map<number, number>();
    for (const r of recs) counts.set(r.device_seq, (counts.get(r.device_seq) ?? 0) + 1);
    const max = Math.max(0, ...counts.keys());
    const upTo = exp ?? max;
    const missing: number[] = [];
    for (let s = 1; s <= upTo; s++) if (!counts.has(s)) missing.push(s);
    const duplicated = [...counts].filter(([, c]) => c > 1).map(([s]) => s);
    const unexpected = exp === null ? [] : [...counts.keys()].filter((s) => s > exp);
    const rejected = recs.filter((r) => r.kind === 'rejected');
    const rejectErrors: Record<string, number> = {};
    for (const r of rejected) rejectErrors[r.error ?? '?'] = (rejectErrors[r.error ?? '?'] ?? 0) + 1;
    return {
      device_id: deviceId,
      expected: exp,
      accepted: recs.length - rejected.length,
      rejected: rejected.length,
      missing,
      duplicated: duplicated.sort((a, b) => a - b),
      unexpected: unexpected.sort((a, b) => a - b),
      rejectErrors,
      ok: missing.length === 0 && duplicated.length === 0 && unexpected.length === 0 && rejected.length === 0 && recs.length > 0,
    };
  });
}
