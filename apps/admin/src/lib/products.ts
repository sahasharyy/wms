import type { LabelItem } from '@wms/labels';
import { fetchAll, supabase } from './supabase';
import type { Product } from './types';

export async function loadProducts(): Promise<Product[]> {
  return fetchAll<Product>((from, to) =>
    supabase
      .from('products')
      .select('id, sku, old_skus, name, base_unit, label, external_id, is_active, storage_type, pack_units(id, product_id, name, factor, label, is_active)')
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

export interface UnitLabelCounts {
  printed: number;
  in_stock: number;
  shipped: number;
  lost: number;
}

/** Нові унікальні наклейки товару (RPC create_unit_labels): мітки для друку. */
export async function createUnitLabels(product: Product, count: number): Promise<LabelItem[]> {
  const { data, error } = await supabase.rpc('create_unit_labels', { p_product_id: product.id, p_count: count });
  if (error) throw error;
  const res = data as { product_label: string; kind: 'piece' | 'box'; labels: Array<{ label: string }> };
  return res.labels.map((l) => ({ kind: 'unit' as const, label: l.label, productLabel: res.product_label, sku: product.sku, name: product.name, unitKind: res.kind }));
}

/** Скільки наклейок товару надруковано, на складі, вивантажено й втрачено на інвентаризації. */
export async function unitLabelCounts(productId: string): Promise<UnitLabelCounts> {
  const rows = await fetchAll<{ status: keyof UnitLabelCounts }>((f, t) => supabase.from('unit_labels').select('status').eq('product_id', productId).range(f, t));
  const out: UnitLabelCounts = { printed: 0, in_stock: 0, shipped: 0, lost: 0 };
  for (const r of rows) out[r.status]++;
  return out;
}
