import type { LabelItem } from '@wms/labels';
import { fetchAll, supabase } from './supabase';
import type { Product } from './types';

export async function loadProducts(): Promise<Product[]> {
  return fetchAll<Product>((from, to) =>
    supabase
      .from('products')
      .select('id, sku, name, base_unit, label, external_id, is_active, pack_units(id, product_id, name, factor, label, is_active)')
      .order('sku')
      .range(from, to),
  );
}

/** Етикетки товару і його активних упаковок. */
export function productLabelItems(products: Product[]): LabelItem[] {
  return products.flatMap((p) => [
    { kind: 'product' as const, label: p.label, sku: p.sku, name: p.name },
    ...p.pack_units
      .filter((u) => u.is_active)
      .map((u) => ({ kind: 'pack' as const, label: u.label, sku: p.sku, name: p.name, packName: u.name, factor: u.factor, baseUnit: p.base_unit })),
  ]);
}

/** Завантажити файл, зібраний у браузері. */
export function downloadBytes(bytes: Uint8Array, fileName: string, type: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
