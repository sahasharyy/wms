import { parseQr } from './labels';
import { toBaseQty } from './units';
import type { BinRow, PackUnitRow, ProductRow, UnitLabelRow, UUID } from './types';

export interface ScanLookup {
  binByLabel(label: string): BinRow | undefined;
  productByLabel(label: string): ProductRow | undefined;
  packByLabel(label: string): PackUnitRow | undefined;
  product(id: UUID): ProductRow | undefined;
  /** Наклейка за міткою (для перерахунку: її кількість іде в рядок товару). */
  unitByLabel?(label: string): UnitLabelRow | undefined;
}

export type ScanErrorCode =
  | 'unknown_code'
  | 'not_found'
  | 'scan_bin_first'
  | 'inactive_bin'
  | 'other_warehouse'
  | 'inactive_product'
  | 'stale_pack'
  | 'wrong_bin'
  | 'wrong_product';

export type ScanOutcome =
  | { type: 'bin'; bin: BinRow }
  | { type: 'item'; bin: BinRow; product: ProductRow; pack: PackUnitRow | null; qty_base: number; unit?: string }
  | { type: 'rack'; label: string }
  | { type: 'error'; code: ScanErrorCode };

/** Що очікує поточний крок (наприклад, рядок листа відбору). */
export interface ScanExpectation {
  bin_id?: UUID;
  product_id?: UUID;
}

/** Комірка за міткою або причина, чому вона не годиться. */
export function resolveBin(lookup: Pick<ScanLookup, 'binByLabel'>, warehouseId: UUID, label: string): BinRow | ScanErrorCode {
  const bin = lookup.binByLabel(label);
  if (!bin) return 'not_found';
  if (bin.warehouse_id !== warehouseId) return 'other_warehouse';
  return bin.is_active ? bin : 'inactive_bin';
}

/** Товар за кодом товару чи упаковки (упаковка дає кількість за коефіцієнтом) або причина відмови. */
export function resolveItem(
  lookup: Pick<ScanLookup, 'productByLabel' | 'packByLabel' | 'product'>,
  code: { kind: 'product' | 'pack'; label: string },
): { product: ProductRow; pack: PackUnitRow | null; qty_base: number } | ScanErrorCode {
  let pack: PackUnitRow | null = null;
  let product: ProductRow | undefined;
  if (code.kind === 'pack') {
    pack = lookup.packByLabel(code.label) ?? null;
    if (!pack) return 'not_found';
    if (!pack.is_active) return 'stale_pack';
    product = lookup.product(pack.product_id);
  } else {
    product = lookup.productByLabel(code.label);
  }
  if (!product) return 'not_found';
  if (!product.is_active) return 'inactive_product';
  return { product, pack, qty_base: toBaseQty(1, pack?.factor ?? 1) };
}

/**
 * Правила сканування з ТЗ:
 * - товар без активної комірки не приймається;
 * - остання відсканована комірка лишається активною;
 * - упаковка одразу дає кількість за коефіцієнтом із довідника;
 * - не та комірка / не той товар — помилка, активна комірка не змінюється.
 */
export class ScanSession {
  activeBin: BinRow | null = null;
  private expectation: ScanExpectation | null = null;

  constructor(
    private readonly lookup: ScanLookup,
    private readonly warehouseId: UUID,
  ) {}

  expect(e: ScanExpectation | null): void {
    this.expectation = e;
  }

  reset(): void {
    this.activeBin = null;
    this.expectation = null;
  }

  scan(raw: string): ScanOutcome {
    const parsed = parseQr(raw);
    if (parsed.kind === 'unknown') return err('unknown_code');

    switch (parsed.kind) {
      case 'rack':
        return { type: 'rack', label: parsed.label };

      case 'bin': {
        const bin = resolveBin(this.lookup, this.warehouseId, parsed.label);
        if (typeof bin === 'string') return err(bin);
        if (this.expectation?.bin_id && this.expectation.bin_id !== bin.id) return err('wrong_bin');
        this.activeBin = bin;
        return { type: 'bin', bin };
      }

      case 'product':
      case 'pack': {
        const item = resolveItem(this.lookup, { kind: parsed.kind, label: parsed.label });
        if (typeof item === 'string') return err(item);
        if (!this.activeBin) return err('scan_bin_first');
        if (this.expectation?.product_id && this.expectation.product_id !== item.product.id) return err('wrong_product');
        return { type: 'item', bin: this.activeBin, ...item };
      }

      case 'unit': {
        const unit = this.lookup.unitByLabel?.(parsed.label);
        const product = this.lookup.productByLabel(parsed.product);
        if (!unit || !product || unit.product_id !== product.id || unit.status !== 'in_stock' || !unit.qty) return err('not_found');
        if (!this.activeBin) return err('scan_bin_first');
        if (this.expectation?.product_id && this.expectation.product_id !== product.id) return err('wrong_product');
        return { type: 'item', bin: this.activeBin, product, pack: null, qty_base: unit.qty, unit: unit.label };
      }
    }
  }
}

const err = (code: ScanErrorCode): ScanOutcome => ({ type: 'error', code });
