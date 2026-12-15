// Інвентаризація, черга розбіжностей і відхилені операції в адмінці.
// Правила — у базі: create_inventory, відкладений тригер розбіжностей, resolve_discrepancies.
import { fetchAll, supabase } from './supabase';
import type { DocumentStatus } from './documents';

export type DiscrepancyStatus = 'open' | 'recount' | 'approved' | 'rejected';
export type DiscrepancyCause = 'negative_balance' | 'inventory' | 'other';

export interface InventoryDoc {
  id: string;
  number: string;
  status: DocumentStatus;
  note: string;
  scope_zone_id: string | null;
  scope_rack_id: string | null;
  created_at: string;
  /** Скільки різних комірок уже перераховано. */
  countedBins: number;
  /** Позиції документа — список артикулів (порожній: усі товари). */
  products: string[];
}

export interface Discrepancy {
  id: string;
  warehouse_id: string;
  product_id: string;
  bin_id: string;
  expected: number;
  actual: number | null;
  cause: DiscrepancyCause;
  status: DiscrepancyStatus;
  document_id: string | null;
  movement_id: string | null;
  created_at: string;
  resolved_at: string | null;
}

export const DISCREPANCY_STATUS_NAMES: Record<DiscrepancyStatus, string> = {
  open: 'Відкрита',
  recount: 'На перерахунку',
  approved: 'Затверджена',
  rejected: 'Відхилена',
};

export const DISCREPANCY_CAUSE_NAMES: Record<DiscrepancyCause, string> = {
  negative_balance: 'Від’ємний залишок',
  inventory: 'Інвентаризація',
  other: 'Інше',
};

/** На скільки зміниться облік, якщо затвердити розбіжність. */
export function discrepancyDelta(d: Pick<Discrepancy, 'cause' | 'expected' | 'actual'>): number {
  return d.cause === 'negative_balance' ? -d.expected : (d.actual ?? 0) - d.expected;
}

export async function loadInventories(warehouseId: string): Promise<InventoryDoc[]> {
  const { data, error } = await supabase
    .from('documents')
    .select('id, number, status, note, scope_zone_id, scope_rack_id, created_at')
    .eq('warehouse_id', warehouseId)
    .eq('type', 'inventory')
    .order('created_at', { ascending: false });
  if (error) throw error;
  const docs = (data ?? []) as Array<Omit<InventoryDoc, 'countedBins' | 'products'>>;
  if (!docs.length) return [];
  const ids = docs.map((d) => d.id);
  const counts = await fetchAll<{ document_id: string; bin_id: string }>((f, t) =>
    supabase.from('inventory_bin_counts').select('document_id, bin_id').in('document_id', ids).range(f, t),
  );
  const lines = await fetchAll<{ document_id: string; product_id: string }>((f, t) =>
    supabase.from('document_lines').select('document_id, product_id').in('document_id', ids).range(f, t),
  );
  const binsByDoc = new Map<string, Set<string>>();
  for (const c of counts) {
    const set = binsByDoc.get(c.document_id) ?? new Set<string>();
    set.add(c.bin_id);
    binsByDoc.set(c.document_id, set);
  }
  return docs.map((d) => ({
    ...d,
    countedBins: binsByDoc.get(d.id)?.size ?? 0,
    products: lines.filter((l) => l.document_id === d.id).map((l) => l.product_id),
  }));
}

export interface InventoryScope {
  warehouse_id: string;
  scope_zone_id?: string | null;
  scope_rack_id?: string | null;
  product_ids?: string[];
  note?: string;
}

export async function createInventory(p: InventoryScope): Promise<{ id: string; number: string }> {
  const { data, error } = await supabase.rpc('create_inventory', { p });
  if (error) throw error;
  return data as { id: string; number: string };
}

export async function loadDiscrepancies(warehouseId: string, opts: { documentId?: string; active?: boolean } = {}): Promise<Discrepancy[]> {
  return fetchAll<Discrepancy>((f, t) => {
    let q = supabase
      .from('discrepancies')
      .select('id, warehouse_id, product_id, bin_id, expected, actual, cause, status, document_id, movement_id, created_at, resolved_at')
      .eq('warehouse_id', warehouseId);
    if (opts.documentId) q = q.eq('document_id', opts.documentId);
    if (opts.active) q = q.in('status', ['open', 'recount']);
    return q.order('created_at', { ascending: false }).range(f, t);
  });
}

export async function resolveDiscrepancies(
  ids: string[],
  decision: 'approve' | 'recount' | 'reject',
  note = '',
): Promise<{ status: string; number?: string; movements?: number; lost_units?: number }> {
  const { data, error } = await supabase.rpc('resolve_discrepancies', { p_ids: ids, p_decision: decision, p_note: note });
  if (error) throw error;
  return data as { status: string; number?: string; movements?: number; lost_units?: number };
}

export interface BinMovement {
  id: string;
  from_bin_id: string | null;
  to_bin_id: string | null;
  qty_base: number;
  reason: string | null;
  created_at_device: string;
  received_at_server: string;
}

/** Рухи товару через комірку після моменту — контекст для рішення за розбіжністю. */
export async function loadMovementsAfter(productId: string, binId: string, since: string): Promise<BinMovement[]> {
  const { data, error } = await supabase
    .from('movements')
    .select('id, from_bin_id, to_bin_id, qty_base, reason, created_at_device, received_at_server')
    .eq('product_id', productId)
    .or(`from_bin_id.eq.${binId},to_bin_id.eq.${binId}`)
    .gte('created_at_device', since)
    .order('created_at_device')
    .limit(50);
  if (error) throw error;
  return (data ?? []) as BinMovement[];
}

export interface RejectedRecord {
  id: number;
  device_id: string;
  record_id: string;
  kind: string;
  payload: Record<string, unknown>;
  error: string;
  pushed_by: string;
  attempts: number;
  received_at_server: string;
}

export async function loadRejected(): Promise<RejectedRecord[]> {
  const { data, error } = await supabase
    .from('rejected_records')
    .select('id, device_id, record_id, kind, payload, error, pushed_by, attempts, received_at_server')
    .order('received_at_server', { ascending: false })
    .limit(500);
  if (error) throw error;
  return (data ?? []) as RejectedRecord[];
}

export async function loadProfiles(): Promise<Map<string, string>> {
  const { data, error } = await supabase.from('profiles').select('user_id, full_name');
  if (error) throw error;
  return new Map(((data ?? []) as Array<{ user_id: string; full_name: string }>).map((p) => [p.user_id, p.full_name]));
}

export interface BinRef {
  id: string;
  code: string;
  warehouse_id: string;
}

export async function loadBinRefs(warehouseId?: string): Promise<Map<string, BinRef>> {
  const rows = await fetchAll<BinRef>((f, t) => {
    let q = supabase.from('bins').select('id, code, warehouse_id');
    if (warehouseId) q = q.eq('warehouse_id', warehouseId);
    return q.range(f, t);
  });
  return new Map(rows.map((b) => [b.id, b]));
}
