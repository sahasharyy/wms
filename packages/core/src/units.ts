/** Кількість в упаковках → базові одиниці (штуки). У журнал потрапляють лише штуки. */
export function toBaseQty(qty: number, factor = 1): number {
  if (!Number.isInteger(qty) || qty <= 0) throw new RangeError(`Quantity must be a positive integer, got ${qty}`);
  if (!Number.isInteger(factor) || factor <= 0) throw new RangeError(`Pack factor must be a positive integer, got ${factor}`);
  const result = qty * factor;
  if (!Number.isSafeInteger(result) || result > 2_147_483_647) throw new RangeError('Quantity too large');
  return result;
}

export interface PackSize {
  name: string;
  factor: number;
}

/**
 * Розкладає штуки на упаковки для показу: 27 шт при коробці 12 → «2 × Коробка + 3 шт».
 * Більші упаковки першими.
 */
export function splitIntoPacks(qtyBase: number, packs: PackSize[], baseUnit = 'шт'): Array<{ name: string; count: number }> {
  const sign = qtyBase < 0 ? -1 : 1;
  let rest = Math.abs(qtyBase);
  const parts: Array<{ name: string; count: number }> = [];
  for (const p of [...packs].filter((p) => p.factor > 1).sort((a, b) => b.factor - a.factor)) {
    const count = Math.floor(rest / p.factor);
    if (count > 0) {
      parts.push({ name: p.name, count: sign * count });
      rest -= count * p.factor;
    }
  }
  if (rest > 0 || parts.length === 0) parts.push({ name: baseUnit, count: sign * rest });
  return parts;
}

export function formatQty(qtyBase: number, packs: PackSize[] = [], baseUnit = 'шт'): string {
  const parts = splitIntoPacks(qtyBase, packs, baseUnit);
  const text = parts.map((p) => (p.name === baseUnit ? `${p.count} ${baseUnit}` : `${p.count} × ${p.name}`)).join(' + ');
  return packs.some((p) => p.factor > 1) && parts.length > 1 ? `${text} (${qtyBase} ${baseUnit})` : text;
}
