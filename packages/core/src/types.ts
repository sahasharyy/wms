export type UUID = string;

export type ZoneType = 'storage' | 'receiving' | 'shipping' | 'defect' | 'transit';
export type DocumentType = 'receipt' | 'shipment' | 'transfer' | 'inter_transfer' | 'inventory' | 'adjustment';
export type DocumentStatus = 'draft' | 'open' | 'done' | 'cancelled';

/** Рух у тому вигляді, як його відправляє телефон (push_batch.movements[]). */
export interface MovementRecord {
  id: UUID;
  product_id: UUID;
  from_bin_id: UUID | null;
  to_bin_id: UUID | null;
  qty_base: number;
  document_id: UUID | null;
  reason: string | null;
  reverses_movement_id: UUID | null;
  user_id: UUID;
  device_seq: number;
  created_at_device: string;
  /** Унікальна наклейка (штука або коробка), якою рухається товар. */
  unit_code?: string;
}

/** Перерахунок однієї комірки (push_batch.bin_counts[]). Порожній lines = комірка порожня. */
export interface BinCountRecord {
  id: UUID;
  document_id: UUID;
  bin_id: UUID;
  user_id: UUID;
  device_seq: number;
  counted_at_device: string;
  lines: Array<{ product_id: UUID; qty: number }>;
  /** Наклейки, відскановані в комірці під час перерахунку; невідскановані при затвердженій нестачі стають «втраченими». */
  unit_codes?: string[];
}

export interface PushBatch {
  device_id: UUID;
  device_name?: string;
  device_clock: string;
  movements: MovementRecord[];
  bin_counts: BinCountRecord[];
}

export type PushResult =
  | { id: UUID; status: 'accepted' | 'duplicate'; server_seq: number }
  | { id: UUID; status: 'rejected'; error: string };

export interface PushResponse {
  server_time: string;
  results: PushResult[];
}

export type SyncTable =
  | 'warehouses'
  | 'zones'
  | 'racks'
  | 'bins'
  | 'products'
  | 'pack_units'
  | 'stock_balances'
  | 'documents'
  | 'document_lines'
  | 'reservations'
  | 'document_totals'
  | 'discrepancies'
  | 'inventory_bin_counts'
  | 'unit_labels'
  /** Рядок видалено на сервері: row = { table, id }. */
  | 'deleted';

export interface Change {
  table: SyncTable;
  seq: number;
  row: Record<string, any>;
}

export interface PullResponse {
  changes: Change[];
  cursor: number;
  has_more: boolean;
  server_time: string;
}

export interface DocumentRow {
  id: UUID;
  type: DocumentType;
  warehouse_id: UUID;
  counterpart_warehouse_id: UUID | null;
  status: DocumentStatus;
  number: string;
  note: string;
  external_ref: string | null;
  created_at: string;
  /** Інвентаризація: обсяг — зона або стелаж (обидва порожні — увесь склад). */
  scope_zone_id?: UUID | null;
  scope_rack_id?: UUID | null;
}

export interface DocumentLineRow {
  id: UUID;
  document_id: UUID;
  line_no: number;
  product_id: UUID;
  bin_id: UUID | null;
  qty_expected: number | null;
}

/** Виконання документа за журналом на сервері (як view document_progress). */
export interface DocumentTotalRow {
  document_id: UUID;
  product_id: UUID;
  qty_done: number;
}

export type DiscrepancyStatus = 'open' | 'recount' | 'approved' | 'rejected';

export interface DiscrepancyRow {
  id: UUID;
  warehouse_id: UUID;
  product_id: UUID;
  bin_id: UUID;
  expected: number;
  actual: number | null;
  cause: 'negative_balance' | 'short_pick' | 'inventory';
  status: DiscrepancyStatus;
  document_id: UUID | null;
  resolved_at: string | null;
}

/** Перерахунок комірки, прийнятий сервером (без позицій: телефону досить знати, що комірку пораховано). */
export interface CountedBinRow {
  id: UUID;
  document_id: UUID;
  bin_id: UUID;
  counted_at_device: string;
}

export interface ReservationRow {
  id: UUID;
  document_id: UUID;
  product_id: UUID;
  bin_id: UUID;
  qty: number;
}

export interface BinRow {
  id: UUID;
  warehouse_id: UUID;
  zone_id: UUID;
  rack_id: UUID | null;
  code: string;
  label: string;
  is_active: boolean;
}

export interface ProductRow {
  id: UUID;
  sku: string;
  name: string;
  base_unit: string;
  label: string;
  is_active: boolean;
  /** Попередні артикули (після перейменування); пошук і ручне введення знаходять товар і за ними. */
  old_skus?: string[];
  /** Як зберігається: кожна штука з наклейкою чи коробка з наклейкою. */
  storage_type?: StorageType;
}

export type StorageType = 'piece' | 'box';
/** lost — не знайдена на інвентаризації (затверджена нестача); знайдену приймають знову. */
export type UnitStatus = 'printed' | 'in_stock' | 'shipped' | 'lost';

/** Унікальна наклейка на штуці чи коробці (стан веде сервер). */
export interface UnitLabelRow {
  id: UUID;
  product_id: UUID;
  label: string;
  kind: StorageType;
  qty: number | null;
  status: UnitStatus;
  warehouse_id: UUID | null;
  bin_id: UUID | null;
  received_at: string | null;
  shipped_at: string | null;
}

export interface PackUnitRow {
  id: UUID;
  product_id: UUID;
  name: string;
  factor: number;
  label: string;
  is_active: boolean;
}
