// Артикул товару з історією: поточний `sku` і попередні `old_skus` (після перейменування).
// Пошук і ручне введення знаходять товар за будь-яким із них; база не дає двом товарам один артикул.

export interface SkuHolder {
  sku: string;
  name?: string;
  old_skus?: string[] | null;
}

export const skuKey = (code: string) => code.trim().toUpperCase();

/** Точний збіг (без регістру й пробілів по краях) з поточним чи попереднім артикулом. */
export function skuMatch(p: SkuHolder, code: string): 'current' | 'old' | null {
  const k = skuKey(code);
  if (!k) return null;
  if (skuKey(p.sku) === k) return 'current';
  return (p.old_skus ?? []).some((o) => skuKey(o) === k) ? 'old' : null;
}

/** Рядок пошуку (≥ 1 символу) входить в артикул, попередній артикул або назву. */
export function productMatchesQuery(p: SkuHolder, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return p.sku.toLowerCase().includes(q) || (p.name ?? '').toLowerCase().includes(q) || (p.old_skus ?? []).some((o) => o.toLowerCase().includes(q));
}

/** «NEW-1 (раніше OLD-1)» — для списків і звітів. */
export function skuWithHistory(p: SkuHolder): string {
  const old = p.old_skus ?? [];
  return old.length ? `${p.sku} (раніше ${old.join(', ')})` : p.sku;
}

/** Товар за артикулом: спершу за поточним, потім за попереднім. */
export function findBySku<T extends SkuHolder>(products: Iterable<T>, code: string): T | undefined {
  let old: T | undefined;
  for (const p of products) {
    const m = skuMatch(p, code);
    if (m === 'current') return p;
    if (m === 'old' && !old) old = p;
  }
  return old;
}
