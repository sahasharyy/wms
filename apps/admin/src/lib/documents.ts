// Документи в адмінці: список, документ із позиціями й поступом, збереження через RPC save_document.
import { pickRouteKey, type LineStatus } from '@wms/core';
import { fetchAll, supabase } from './supabase';

export type DocumentStatus = 'draft' | 'open' | 'done' | 'cancelled';
export type DocumentType = 'receipt' | 'shipment' | 'transfer' | 'inter_transfer' | 'inventory' | 'adjustment';

export interface DocumentRow {
  id: string;
  type: DocumentType;
  warehouse_id: string;
  status: DocumentStatus;
  number: string;
  note: string;
  external_ref: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface DocumentLine {
  id?: string;
  product_id: string;
  qty_expected: number | null;
}

export interface ProgressRow {
  product_id: string;
  qty_expected: number | null;
  qty_done: number;
}

export interface DocumentSummary extends DocumentRow {
  lines: number;
  expected: number;
  done: number;
}

export const DOCUMENT_TYPE_NAMES: Record<DocumentType, string> = {
  receipt: 'Приймання',
  shipment: 'Відвантаження',
  transfer: 'Переміщення',
  inter_transfer: 'Між складами',
  inventory: 'Інвентаризація',
  adjustment: 'Коригування',
};

export const DOCUMENT_STATUS_NAMES: Record<DocumentStatus, string> = {
  draft: 'Чернетка',
  open: 'Відкритий',
  done: 'Завершений',
  cancelled: 'Скасований',
};

export const LINE_STATUS_NAMES: Record<LineStatus, string> = {
  pending: 'очікується',
  partial: 'частково',
  complete: 'прийнято',
  over: 'надлишок',
  unplanned: 'не в документі',
};

const DOC_COLUMNS = 'id, type, warehouse_id, status, number, note, external_ref, created_by, created_at, updated_at';

/** Документи складу з підсумками поступу (новіші вгорі). */
export async function loadDocuments(warehouseId: string, type: DocumentType = 'receipt'): Promise<DocumentSummary[]> {
  const docs = await fetchAll<DocumentRow>((from, to) =>
    supabase.from('documents').select(DOC_COLUMNS).eq('warehouse_id', warehouseId).eq('type', type).order('created_at', { ascending: false }).range(from, to),
  );
  if (!docs.length) return [];
  const ids = docs.map((d) => d.id);
  const progress: Array<ProgressRow & { document_id: string }> = [];
  const lineDocs: string[] = [];
  // Пакетами: список id іде в URL запиту.
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const [p, l] = await Promise.all([
      supabase.from('document_progress').select('document_id, product_id, qty_expected, qty_done').in('document_id', chunk),
      supabase.from('document_lines').select('document_id').in('document_id', chunk),
    ]);
    const err = p.error ?? l.error;
    if (err) throw err;
    progress.push(...((p.data ?? []) as Array<ProgressRow & { document_id: string }>));
    lineDocs.push(...((l.data ?? []) as Array<{ document_id: string }>).map((r) => r.document_id));
  }
  return docs.map((d) => {
    const rows = progress.filter((p) => p.document_id === d.id);
    return {
      ...d,
      lines: lineDocs.filter((id) => id === d.id).length,
      expected: rows.reduce((s, r) => s + (r.qty_expected ?? 0), 0),
      done: rows.reduce((s, r) => s + r.qty_done, 0),
    };
  });
}

export async function loadDocument(id: string): Promise<{ doc: DocumentRow; lines: DocumentLine[]; progress: ProgressRow[] }> {
  const [d, l, p] = await Promise.all([
    supabase.from('documents').select(DOC_COLUMNS).eq('id', id).maybeSingle(),
    supabase.from('document_lines').select('id, product_id, qty_expected, line_no').eq('document_id', id).order('line_no'),
    supabase.from('document_progress').select('product_id, qty_expected, qty_done').eq('document_id', id),
  ]);
  const err = d.error ?? l.error ?? p.error;
  if (err) throw err;
  if (!d.data) throw new Error('Документ не знайдено або немає доступу');
  return {
    doc: d.data as DocumentRow,
    lines: ((l.data ?? []) as Array<DocumentLine & { line_no: number }>).map(({ id, product_id, qty_expected }) => ({ id, product_id, qty_expected })),
    progress: (p.data ?? []) as ProgressRow[],
  };
}

export interface SaveDocument {
  id?: string;
  type?: 'receipt' | 'shipment';
  warehouse_id?: string;
  number?: string;
  note?: string;
  external_ref?: string;
  lines: DocumentLine[];
}

export async function saveDocument(doc: SaveDocument): Promise<{ id: string; number: string; status: DocumentStatus }> {
  const { data, error } = await supabase.rpc('save_document', {
    p: { ...doc, lines: doc.lines.map((l) => ({ product_id: l.product_id, qty_expected: l.qty_expected })) },
  });
  if (error) throw error;
  return data as { id: string; number: string; status: DocumentStatus };
}

export async function setDocumentStatus(id: string, status: 'done' | 'cancelled'): Promise<void> {
  const { error } = await supabase.from('documents').update({ status }).eq('id', id);
  if (error) throw error;
}

export interface Shortage {
  product_id: string;
  missing: number;
}

/** Сформувати (або перебудувати) лист відбору: резерви за маршрутом, документ стає відкритим. */
export async function releaseShipment(id: string): Promise<Shortage[]> {
  const { data, error } = await supabase.rpc('release_shipment', { p_document_id: id });
  if (error) throw error;
  return ((data as { shortages?: Shortage[] } | null)?.shortages ?? []) as Shortage[];
}

export interface PickLine {
  product_id: string;
  bin_id: string;
  bin_code: string;
  qty: number;
  route: string;
}

/** Лист відбору — незібрані резерви документа в порядку обходу складу. */
export async function loadPickList(documentId: string): Promise<PickLine[]> {
  const { data, error } = await supabase
    .from('reservations')
    .select('product_id, bin_id, qty, bins(code, level, position, racks(code))')
    .eq('document_id', documentId);
  if (error) throw error;
  type Row = { product_id: string; bin_id: string; qty: number; bins: { code: string; level: number | null; position: number | null; racks: { code: string } | null } | null };
  return ((data ?? []) as unknown as Row[])
    .map((r) => ({
      product_id: r.product_id,
      bin_id: r.bin_id,
      bin_code: r.bins?.code ?? '?',
      qty: r.qty,
      route: pickRouteKey(r.bins?.racks?.code ?? null, r.bins?.level ?? null, r.bins?.position ?? null, r.bins?.code ?? ''),
    }))
    .sort((a, b) => (a.route < b.route ? -1 : a.route > b.route ? 1 : 0));
}

/** Завершити відвантаження: списати відібране із зони відвантаження і закрити документ. */
export async function completeShipment(id: string): Promise<Array<{ product_id: string; bin_id: string; qty: number }>> {
  const { data, error } = await supabase.rpc('complete_shipment', { p_document_id: id });
  if (error) throw error;
  return ((data as { written_off?: Array<{ product_id: string; bin_id: string; qty: number }> } | null)?.written_off ?? []);
}
