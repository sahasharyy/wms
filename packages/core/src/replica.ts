import { balanceKey, type BalanceKey } from './balances';
import { findBySku } from './sku';
import type { BinRow, Change, CountedBinRow, DiscrepancyRow, DocumentLineRow, DocumentRow, DocumentTotalRow, DocumentType, PackUnitRow, ProductRow, ReservationRow, SyncTable, UnitLabelRow, UUID, ZoneType } from './types';
import type { PlacedBin, RackPlace } from './putaway';

/**
 * Локальна копія даних складу на телефоні. На пристрої — SQLite;
 * зміни й новий курсор мають застосовуватися в одній транзакції.
 */
export interface Replica {
  cursor(): Promise<number>;
  applyChanges(changes: Change[], cursor: number, serverTime: string): Promise<void>;
  /** Епоха сервера, від якої взято копію (див. SyncClient). */
  epoch?(): Promise<string | null>;
  setEpoch?(epoch: string): Promise<void>;
  /** Стерти копію і почати з курсора 0. */
  reset?(): Promise<void>;
}

export const replicaRowKey = (table: SyncTable, row: Record<string, any>): string =>
  table === 'stock_balances'
    ? balanceKey(row.product_id, row.bin_id)
    : table === 'document_totals'
      ? `${row.document_id}|${row.product_id}`
      : row.id;

const LABELLED: ReadonlySet<SyncTable> = new Set(['bins', 'racks', 'products', 'pack_units', 'unit_labels']);

/**
 * Реалізація в пам'яті: для тестів і як основа SQLite-версії, яка тримає
 * ту саму структуру в пам'яті для синхронних пошуків під час сканування.
 */
export class MemoryReplica implements Replica {
  protected tables = new Map<SyncTable, Map<string, Record<string, any>>>();
  protected byLabel = new Map<string, Record<string, any>>();
  protected _cursor = 0;
  protected _epoch: string | null = null;
  lastSyncAt: string | null = null;

  async epoch(): Promise<string | null> {
    return this._epoch;
  }
  async setEpoch(epoch: string): Promise<void> {
    this._epoch = epoch;
  }
  async reset(): Promise<void> {
    this.clearMemory();
  }

  async cursor(): Promise<number> {
    return this._cursor;
  }

  /** Синхронний доступ для інтерфейсу. */
  get currentCursor(): number {
    return this._cursor;
  }

  async applyChanges(changes: Change[], cursor: number, serverTime: string): Promise<void> {
    for (const c of changes) {
      if (c.table === 'deleted') this.remove(c.row.table as SyncTable, c.row.id as string);
      else this.put(c.table, c.row);
    }
    this._cursor = Math.max(this._cursor, cursor);
    this.lastSyncAt = serverTime;
  }

  protected put(table: SyncTable, row: Record<string, any>): void {
    let t = this.tables.get(table);
    if (!t) this.tables.set(table, (t = new Map()));
    const key = replicaRowKey(table, row);
    const prev = t.get(key);
    if (prev && LABELLED.has(table)) this.byLabel.delete(`${table}:${prev.label}`);
    t.set(key, row);
    if (LABELLED.has(table) && row.label) this.byLabel.set(`${table}:${row.label}`, row);
  }

  protected remove(table: SyncTable, key: string): void {
    const t = this.tables.get(table);
    const prev = t?.get(key);
    if (!t || !prev) return;
    if (LABELLED.has(table)) this.byLabel.delete(`${table}:${prev.label}`);
    t.delete(key);
  }

  protected clearMemory(): void {
    this.tables.clear();
    this.byLabel.clear();
    this._cursor = 0;
    this.lastSyncAt = null;
  }

  rows<T = Record<string, any>>(table: SyncTable): T[] {
    return [...(this.tables.get(table)?.values() ?? [])] as T[];
  }

  get<T = Record<string, any>>(table: SyncTable, id: string): T | undefined {
    return this.tables.get(table)?.get(id) as T | undefined;
  }

  /** Знімок залишків із сервера (без черги — для цього є localBalances). */
  balances(warehouseId?: UUID): Map<BalanceKey, number> {
    const out = new Map<BalanceKey, number>();
    for (const r of this.rows<{ product_id: UUID; bin_id: UUID; warehouse_id: UUID; qty: number }>('stock_balances')) {
      if (!warehouseId || r.warehouse_id === warehouseId) out.set(balanceKey(r.product_id, r.bin_id), r.qty);
    }
    return out;
  }

  binByLabel(label: string): BinRow | undefined {
    return this.byLabel.get(`bins:${label}`) as BinRow | undefined;
  }
  unitByLabel(label: string): UnitLabelRow | undefined {
    return this.byLabel.get(`unit_labels:${label}`) as UnitLabelRow | undefined;
  }
  productByLabel(label: string): ProductRow | undefined {
    return this.byLabel.get(`products:${label}`) as ProductRow | undefined;
  }
  packByLabel(label: string): PackUnitRow | undefined {
    return this.byLabel.get(`pack_units:${label}`) as PackUnitRow | undefined;
  }
  product(id: UUID): ProductRow | undefined {
    return this.get<ProductRow>('products', id);
  }
  bin(id: UUID): BinRow | undefined {
    return this.get<BinRow>('bins', id);
  }
  zoneTypeOfBin(binId: UUID): ZoneType | undefined {
    const bin = this.bin(binId);
    return bin ? this.get<{ type: ZoneType }>('zones', bin.zone_id)?.type : undefined;
  }
  /** Усі комірки складу з розташуванням (рівень, позиція). */
  binsOf(warehouseId: UUID): PlacedBin[] {
    return this.rows<PlacedBin>('bins').filter((b) => b.warehouse_id === warehouseId);
  }
  racksOf(warehouseId: UUID): Map<UUID, RackPlace> {
    return new Map(this.rows<RackPlace & { warehouse_id: UUID }>('racks').filter((r) => r.warehouse_id === warehouseId).map((r) => [r.id, r]));
  }
  zoneType(zoneId: UUID): ZoneType | undefined {
    return this.get<{ type: ZoneType }>('zones', zoneId)?.type;
  }
  packsOf(productId: UUID): PackUnitRow[] {
    return this.rows<PackUnitRow>('pack_units').filter((p) => p.product_id === productId && p.is_active);
  }
  /** Відкриті (видані в роботу) документи складу заданого типу, новіші вгорі. Чернетки телефон не показує. */
  openDocuments(warehouseId: UUID, type: DocumentType): DocumentRow[] {
    return this.rows<DocumentRow>('documents')
      .filter((d) => d.type === type && d.status === 'open' && (d.warehouse_id === warehouseId || d.counterpart_warehouse_id === warehouseId))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }
  document(id: UUID): DocumentRow | undefined {
    return this.get<DocumentRow>('documents', id);
  }
  documentLines(documentId: UUID): DocumentLineRow[] {
    return this.rows<DocumentLineRow>('document_lines')
      .filter((l) => l.document_id === documentId)
      .sort((a, b) => a.line_no - b.line_no);
  }
  documentTotals(documentId: UUID): DocumentTotalRow[] {
    return this.rows<DocumentTotalRow>('document_totals').filter((t) => t.document_id === documentId);
  }
  discrepancies(): DiscrepancyRow[] {
    return this.rows<DiscrepancyRow>('discrepancies');
  }
  countedBins(documentId: UUID): CountedBinRow[] {
    return this.rows<CountedBinRow>('inventory_bin_counts').filter((c) => c.document_id === documentId);
  }
  /** Усі резерви в репліці (лише відкритих документів: закриття знімає їх на сервері). */
  reservations(): ReservationRow[] {
    return this.rows<ReservationRow>('reservations');
  }
  reservationsOf(documentId: UUID): ReservationRow[] {
    return this.rows<ReservationRow>('reservations').filter((r) => r.document_id === documentId);
  }
  /** Ручне введення: людиночитний код комірки або SKU з етикетки. */
  findByText(text: string, warehouseId: UUID): { bin?: BinRow; product?: ProductRow } {
    const t = text.trim().toUpperCase();
    if (!t) return {};
    // Код унікальний лише серед активних комірок: деактивована комірка видаленого стелажа може мати
    // той самий код, що й нова. Беремо активну, а неактивну — лише якщо іншої немає (скан скаже, що вона вимкнена).
    const bins = this.rows<BinRow>('bins').filter((b) => b.warehouse_id === warehouseId && b.code.toUpperCase() === t);
    const bin = bins.find((b) => b.is_active) ?? bins[0];
    const product = findBySku(this.rows<ProductRow>('products'), t);
    return { bin, product };
  }
}
