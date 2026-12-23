// Дані для звітів і списку пристроїв. Права — RLS: кожен бачить лише свої склади.
import type { StockRow } from '@wms/core';
import type { ZoneType } from './layout-data';
import { fetchAll, supabase } from './supabase';

export async function loadStock(warehouseId: string): Promise<StockRow[]> {
  return fetchAll<StockRow>((f, t) =>
    supabase.from('stock_available').select('product_id, bin_id, qty, reserved').eq('warehouse_id', warehouseId).neq('qty', 0).order('bin_id').order('product_id').range(f, t),
  );
}

export interface StockPlace {
  code: string;
  warehouse_id: string;
  zone_type: ZoneType;
}

/** Місця всіх видимих складів із типом зони — і вимкнені теж: залишок на них має бути видно. */
export async function loadStockPlaces(): Promise<Map<string, StockPlace>> {
  const rows = await fetchAll<any>((f, t) => supabase.from('bins').select('id, code, warehouse_id, zones(type)').order('id').range(f, t));
  return new Map(rows.map((b) => [b.id, { code: b.code, warehouse_id: b.warehouse_id, zone_type: b.zones.type }]));
}

export interface JournalRow {
  id: string;
  product_id: string;
  from_bin_id: string | null;
  to_bin_id: string | null;
  from_warehouse_id: string | null;
  to_warehouse_id: string | null;
  qty_base: number;
  document_id: string | null;
  reason: string | null;
  user_id: string;
  /** Хто надіслав операцію: інший, ніж автор, лише коли чергу відправили під іншим обліковим записом. */
  pushed_by: string;
  device_id: string;
  created_at_device: string;
  received_at_server: string;
}

/** Межа, після якої журнал обрізається: звіт за дуже довгий період треба звузити. */
export const JOURNAL_LIMIT = 20_000;

/** Рухи складу (з нього або на нього) за період часу пристрою [from, to). */
export async function loadJournal(warehouseId: string, from: string, to: string): Promise<{ rows: JournalRow[]; truncated: boolean }> {
  const rows: JournalRow[] = [];
  const page = 1000;
  for (let f = 0; f < JOURNAL_LIMIT; f += page) {
    const { data, error } = await supabase
      .from('movements')
      .select('id, product_id, from_bin_id, to_bin_id, from_warehouse_id, to_warehouse_id, qty_base, document_id, reason, user_id, pushed_by, device_id, created_at_device, received_at_server')
      .or(`from_warehouse_id.eq.${warehouseId},to_warehouse_id.eq.${warehouseId}`)
      .gte('created_at_device', from)
      .lt('created_at_device', to)
      .order('created_at_device')
      .order('server_seq')
      .range(f, f + page - 1);
    if (error) throw error;
    rows.push(...((data ?? []) as JournalRow[]));
    if (!data || data.length < page) return { rows, truncated: false };
  }
  return { rows, truncated: true };
}

/** «Хто» в журналі: автор, а якщо операцію надіслав хтось інший — і він теж. */
export function whoText(r: Pick<JournalRow, 'user_id' | 'pushed_by'>, people: Map<string, string>): string {
  const name = (id: string) => people.get(id) || id.slice(0, 8);
  return r.pushed_by === r.user_id ? name(r.user_id) : `${name(r.user_id)} (надіслав обліковий запис: ${name(r.pushed_by)})`;
}

/** Номери документів за id (для журналу). */
export async function loadDocumentNumbers(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await supabase.from('documents').select('id, number').in('id', ids.slice(i, i + 100));
    if (error) throw error;
    for (const d of (data ?? []) as Array<{ id: string; number: string }>) out.set(d.id, d.number);
  }
  return out;
}

export interface DeviceRow {
  id: string;
  name: string;
  last_seen_at: string | null;
  last_clock_skew_ms: number | null;
  app_platform: 'android' | 'ios' | null;
  app_version_code: number | null;
  app_version_name: string | null;
  users: string[];
  rejected: number;
}

export async function loadDevices(): Promise<DeviceRow[]> {
  const [devices, links, people, rejected] = await Promise.all([
    supabase.from('devices').select('id, name, last_seen_at, last_clock_skew_ms, app_platform, app_version_code, app_version_name').order('last_seen_at', { ascending: false, nullsFirst: false }),
    supabase.from('device_users').select('device_id, user_id'),
    supabase.from('profiles').select('user_id, full_name'),
    supabase.from('rejected_records').select('device_id'),
  ]);
  for (const r of [devices, links, people, rejected]) if (r.error) throw r.error;
  const names = new Map(((people.data ?? []) as Array<{ user_id: string; full_name: string }>).map((p) => [p.user_id, p.full_name]));
  const users = new Map<string, string[]>();
  for (const l of (links.data ?? []) as Array<{ device_id: string; user_id: string }>) {
    users.set(l.device_id, [...(users.get(l.device_id) ?? []), names.get(l.user_id) || l.user_id.slice(0, 8)]);
  }
  const rej = new Map<string, number>();
  for (const r of (rejected.data ?? []) as Array<{ device_id: string }>) rej.set(r.device_id, (rej.get(r.device_id) ?? 0) + 1);
  return ((devices.data ?? []) as Array<Omit<DeviceRow, 'users' | 'rejected'>>).map((d) => ({ ...d, users: users.get(d.id) ?? [], rejected: rej.get(d.id) ?? 0 }));
}

/** Скільки днів показує вікно «Надходження і вивантаження»; сам журнал рухів зберігається назавжди. */
export const HISTORY_DAYS = 60;

export interface FlowRow extends JournalRow {
  unit_labels: { label: string; kind: 'piece' | 'box' } | null;
}

/**
 * Надходження на склад і вибуття з нього за останні {@link HISTORY_DAYS} днів:
 * рухи, що перетинають межу складу (ззовні/на інший склад), без переміщень усередині.
 */
export async function loadFlows(warehouseId: string): Promise<{ arrivals: FlowRow[]; departures: FlowRow[]; truncated: boolean }> {
  const since = new Date(Date.now() - HISTORY_DAYS * 86_400_000).toISOString();
  const rows: FlowRow[] = [];
  const page = 1000;
  let truncated = true;
  for (let f = 0; f < JOURNAL_LIMIT; f += page) {
    const { data, error } = await supabase
      .from('movements')
      .select(
        'id, product_id, from_bin_id, to_bin_id, from_warehouse_id, to_warehouse_id, qty_base, document_id, reason, user_id, pushed_by, device_id, created_at_device, received_at_server, unit_labels(label, kind)',
      )
      .or(`from_warehouse_id.eq.${warehouseId},to_warehouse_id.eq.${warehouseId}`)
      .gte('created_at_device', since)
      .order('created_at_device', { ascending: false })
      .order('server_seq', { ascending: false })
      .range(f, f + page - 1);
    if (error) throw error;
    rows.push(...((data ?? []) as unknown as FlowRow[]));
    if (!data || data.length < page) {
      truncated = false;
      break;
    }
  }
  const crosses = (r: FlowRow) => r.from_warehouse_id !== r.to_warehouse_id;
  return {
    arrivals: rows.filter((r) => crosses(r) && r.to_warehouse_id === warehouseId),
    departures: rows.filter((r) => crosses(r) && r.from_warehouse_id === warehouseId),
    truncated,
  };
}
