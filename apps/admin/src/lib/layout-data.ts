import type { Rotation } from '@wms/core';
import { fetchAll, supabase } from './supabase';

export type ZoneType = 'storage' | 'receiving' | 'shipping' | 'defect' | 'transit';

export interface Zone {
  id: string;
  warehouse_id: string;
  code: string;
  name: string;
  type: ZoneType;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Rack {
  id: string;
  warehouse_id: string;
  zone_id: string;
  code: string;
  label: string;
  x: number;
  y: number;
  rotation: Rotation;
  width: number;
  depth: number;
  levels_count: number;
  bins_per_level: number;
  bin_code_pattern: string;
}

export interface Bin {
  id: string;
  zone_id: string;
  rack_id: string | null;
  level: number | null;
  position: number | null;
  code: string;
  label: string;
  is_active: boolean;
}

export interface StockLine {
  product_id: string;
  bin_id: string;
  qty: number;
  products: { sku: string; name: string; base_unit: string; old_skus: string[] };
}

export interface LayoutData {
  zones: Zone[];
  racks: Rack[];
  bins: Bin[];
  stock: StockLine[];
}

export const ZONE_TYPE_NAMES: Record<ZoneType, string> = {
  storage: 'Зберігання',
  receiving: 'Приймання',
  shipping: 'Відвантаження',
  defect: 'Брак',
  transit: 'В дорозі',
};

// numeric з PostgREST приходить числом, але без схеми типів підстрахуємось.
const num = (v: unknown) => Number(v);

export async function loadLayout(warehouseId: string): Promise<LayoutData> {
  const [zones, racks, bins, stock] = await Promise.all([
    fetchAll<Zone>((f, t) =>
      supabase.from('zones').select('id, warehouse_id, code, name, type, x, y, width, height').eq('warehouse_id', warehouseId).is('deleted_at', null).order('code').range(f, t),
    ),
    fetchAll<Rack>((f, t) =>
      supabase
        .from('racks')
        .select('id, warehouse_id, zone_id, code, label, x, y, rotation, width, depth, levels_count, bins_per_level, bin_code_pattern')
        .eq('warehouse_id', warehouseId)
        .is('deleted_at', null)
        .order('code')
        .range(f, t),
    ),
    fetchAll<Bin>((f, t) =>
      supabase.from('bins').select('id, zone_id, rack_id, level, position, code, label, is_active').eq('warehouse_id', warehouseId).order('code').range(f, t),
    ),
    fetchAll<StockLine>((f, t) =>
      // Вкладений many-to-one PostgREST віддає об'єктом; без схеми типів supabase-js вважає його масивом.
      supabase.from('stock_balances').select('product_id, bin_id, qty, products(sku, name, base_unit, old_skus)').eq('warehouse_id', warehouseId).neq('qty', 0).range(f, t).returns<StockLine[]>(),
    ),
  ]);
  return {
    zones: zones.map((z) => ({ ...z, x: num(z.x), y: num(z.y), width: num(z.width), height: num(z.height) })),
    racks: racks.map((r) => ({ ...r, x: num(r.x), y: num(r.y), width: num(r.width), depth: num(r.depth), rotation: num(r.rotation) as Rotation })),
    bins,
    stock,
  };
}

export interface RackPayload {
  id?: string;
  warehouse_id: string;
  zone_id: string;
  code: string;
  x: number;
  y: number;
  rotation: Rotation;
  width: number;
  depth: number;
  levels_count: number;
  bins_per_level: number;
  bin_code_pattern?: string;
  disabled?: Array<{ level: number; position: number }>;
}

export async function saveRacks(racks: RackPayload[]): Promise<Array<{ id: string; code: string }>> {
  const { data, error } = await supabase.rpc('save_racks', { p_racks: racks });
  if (error) throw error;
  return (data as { racks: Array<{ id: string; code: string }> }).racks;
}

export const rackPayload = (r: Rack, patch: Partial<RackPayload> = {}): RackPayload => ({
  id: r.id,
  warehouse_id: r.warehouse_id,
  zone_id: r.zone_id,
  code: r.code,
  x: r.x,
  y: r.y,
  rotation: r.rotation,
  width: r.width,
  depth: r.depth,
  levels_count: r.levels_count,
  bins_per_level: r.bins_per_level,
  bin_code_pattern: r.bin_code_pattern,
  ...patch,
});

/** Зведення по стелажу для заливки плану й пошуку. */
export interface RackStats {
  active: number;
  occupied: number;
  /** Скільки шуканого товару на стелажі (пошук артикула). */
  found: number;
}

export function rackStats(data: LayoutData, matchProducts: Set<string> | null): Map<string, RackStats> {
  const binRack = new Map(data.bins.filter((b) => b.rack_id).map((b) => [b.id, b.rack_id!]));
  const stats = new Map<string, RackStats>(data.racks.map((r) => [r.id, { active: 0, occupied: 0, found: 0 }]));
  for (const b of data.bins) if (b.rack_id && b.is_active) stats.get(b.rack_id)!.active++;
  const occupiedBins = new Set<string>();
  for (const s of data.stock) {
    const rack = binRack.get(s.bin_id);
    if (!rack) continue;
    if (s.qty > 0 && !occupiedBins.has(s.bin_id)) {
      occupiedBins.add(s.bin_id);
      stats.get(rack)!.occupied++;
    }
    if (matchProducts?.has(s.product_id)) stats.get(rack)!.found += s.qty;
  }
  return stats;
}
