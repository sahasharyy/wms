import { describe, expect, test } from 'vitest';
import { binCode, uuidv7 } from '@wms/core';
import { asUser, createDb, createUser, createWarehouse, rpc, type Db } from './harness';

async function setup() {
  const db = await createDb();
  const k1 = await createWarehouse(db, 'K1');
  const k2 = await createWarehouse(db, 'K2', k1.products);
  const manager = await createUser(db, { name: 'Завідувач K1', warehouses: [[k1.warehouseId, 'warehouse_manager']] });
  const keeper = await createUser(db, { name: 'Комірник K1', warehouses: [[k1.warehouseId, 'storekeeper']] });
  const zoneB = (await db.query<{ id: string }>(
    `insert into zones (warehouse_id, code, name, type, x, y, width, height) values ($1, 'B', 'Зона B', 'storage', 20, 0, 10, 10) returning id`,
    [k1.warehouseId],
  )).rows[0]!.id;
  return { db, k1, k2, manager, keeper, zoneB };
}

const rack = (warehouseId: string, zoneId: string, extra: Record<string, unknown> = {}) => ({
  warehouse_id: warehouseId,
  zone_id: zoneId,
  code: 'A-05',
  x: 1,
  y: 1,
  rotation: 0,
  width: 2,
  depth: 1,
  levels_count: 2,
  bins_per_level: 3,
  ...extra,
});

async function bins(db: Db, rackId: string) {
  return (
    await db.query<{ level: number; position: number; code: string; label: string; is_active: boolean; zone_id: string }>(
      'select level, position, code, label, is_active, zone_id from bins where rack_id = $1 order by level, position',
      [rackId],
    )
  ).rows;
}

async function stockOne(db: Db, user: string, k1: Awaited<ReturnType<typeof createWarehouse>>, binId: string) {
  const device = crypto.randomUUID();
  const mv = (seq: number, from: string | null, to: string) => ({
    id: uuidv7(), product_id: k1.products[0], from_bin_id: from, to_bin_id: to, qty_base: 1, document_id: null, reason: null,
    reverses_movement_id: null, user_id: user, device_seq: seq, created_at_device: new Date().toISOString(),
  });
  const res = await rpc(db, user, 'push_batch', {
    p_batch: { device_id: device, device_name: 't', device_clock: new Date().toISOString(), bin_counts: [], movements: [mv(1, null, k1.receivingBin), mv(2, k1.receivingBin, binId)] },
  });
  expect(res.results.map((r: any) => r.status)).toEqual(['accepted', 'accepted']);
}

describe('save_racks', () => {
  test('bin_code in the database equals binCode in the core', async () => {
    const db = await createDb();
    for (const [p, r, l, pos] of [['{rack}-{level}-{pos}', 'A-03', 2, 4], ['{rack}.{level:2}.{pos:2}', 'B1', 3, 12], ['{rack}-{level}{pos:3}', 'C', 10, 7], ['{rack}-{level:2}-{pos}', 'D', 123, 1]] as const) {
      const sql = (await db.query<{ c: string }>('select public.bin_code($1, $2, $3, $4) as c', [p, r, l, pos])).rows[0]!.c;
      expect(sql).toBe(binCode(p, r, l, pos));
    }
  });

  test('new rack gets its whole grid; resizing keeps labels, deactivates, reactivates', async () => {
    const { db, k1, manager } = await setup();
    const res = await rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, k1.storageZone)] });
    const id = res.racks[0].id;
    expect(res.racks[0]).toMatchObject({ code: 'A-05', bins_active: 6, bins_total: 6 });
    const before = await bins(db, id);
    expect(before.map((b) => b.code)).toEqual(['A-05-1-1', 'A-05-1-2', 'A-05-1-3', 'A-05-2-1', 'A-05-2-2', 'A-05-2-3']);

    // Менше позицій і одна вимкнена клітинка.
    const r2 = await rpc(db, manager, 'save_racks', {
      p_racks: [rack(k1.warehouseId, k1.storageZone, { id, bins_per_level: 2, disabled: [{ level: 2, position: 1 }] })],
    });
    expect(r2.racks[0]).toMatchObject({ bins_active: 3, bins_total: 6 });
    // Знову більше: ті самі комірки повертаються з тими самими мітками.
    await rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, k1.storageZone, { id, disabled: [] })] });
    const after = await bins(db, id);
    expect(after.map((b) => [b.label, b.is_active])).toEqual(before.map((b) => [b.label, true]));
  });

  test('renaming the rack or the pattern renames codes, labels stay', async () => {
    const { db, k1, manager } = await setup();
    const id = (await rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, k1.storageZone)] })).racks[0].id;
    const labels = (await bins(db, id)).map((b) => b.label);
    await rpc(db, manager, 'save_racks', {
      p_racks: [rack(k1.warehouseId, k1.storageZone, { id, code: 'A-06', bin_code_pattern: '{rack}.{level:2}.{pos:2}' })],
    });
    const after = await bins(db, id);
    expect(after.map((b) => b.code)).toEqual(['A-06.01.01', 'A-06.01.02', 'A-06.01.03', 'A-06.02.01', 'A-06.02.02', 'A-06.02.03']);
    expect(after.map((b) => b.label)).toEqual(labels);
  });

  test('a deleted rack frees its codes; an active duplicate is refused', async () => {
    const { db, k1, manager } = await setup();
    const first = (await rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, k1.storageZone)] })).racks[0].id;
    await expect(rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, k1.storageZone, { x: 4 })] })).rejects.toThrow(/rack_code_taken/);
    await asUser(db, manager, (tx) => tx.query('update racks set deleted_at = now() where id = $1', [first]));
    const second = await rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, k1.storageZone, { x: 4 })] });
    expect(second.racks[0].bins_active).toBe(6);
    // Код комірки, зайнятий активною коміркою іншого стелажа (A-01 з фікстури).
    await expect(
      rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, k1.storageZone, { code: 'A-01', x: 6, y: 5 })] }),
    ).rejects.toThrow(/rack_code_taken|bin_code_taken/);
  });

  test('stock blocks shrinking, disabling and moving to another zone; moving inside the zone is fine', async () => {
    const { db, k1, manager, zoneB } = await setup();
    const id = (await rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, k1.storageZone)] })).racks[0].id;
    const binId = (await db.query<{ id: string }>('select id from bins where rack_id = $1 and level = 2 and position = 3', [id])).rows[0]!.id;
    await stockOne(db, manager, k1, binId);

    await expect(rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, k1.storageZone, { id, bins_per_level: 2 })] })).rejects.toThrow(/bin_has_stock/);
    await expect(
      rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, k1.storageZone, { id, disabled: [{ level: 2, position: 3 }] })] }),
    ).rejects.toThrow(/bin_has_stock/);
    await expect(rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, zoneB, { id, x: 21 })] })).rejects.toThrow(/bin_has_stock/);
    await expect(asUser(db, manager, (tx) => tx.query('update racks set deleted_at = now() where id = $1', [id]))).rejects.toThrow(/bin_has_stock/);

    await rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, k1.storageZone, { id, x: 3, rotation: 90 })] });
    expect((await bins(db, id)).every((b) => b.is_active)).toBe(true);
  });

  test('an empty rack moves to another zone together with its bins', async () => {
    const { db, k1, manager, zoneB } = await setup();
    const id = (await rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, k1.storageZone)] })).racks[0].id;
    await rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, zoneB, { id, x: 22 })] });
    expect(new Set((await bins(db, id)).map((b) => b.zone_id))).toEqual(new Set([zoneB]));
  });

  test('a whole row is one transaction', async () => {
    const { db, k1, manager } = await setup();
    const row = ['A-10', 'A-11', 'A-01'].map((code, i) => rack(k1.warehouseId, k1.storageZone, { code, x: 1 + i * 1.2, y: 6 }));
    await expect(rpc(db, manager, 'save_racks', { p_racks: row })).rejects.toThrow(/rack_code_taken|bin_code_taken/);
    expect((await db.query(`select 1 from racks where code in ('A-10', 'A-11')`)).rows).toHaveLength(0);
  });

  test('validation: zone type, other warehouse, outside the room, grid size', async () => {
    const { db, k1, k2, manager } = await setup();
    const rcvZone = (await db.query<{ zone_id: string }>('select zone_id from bins where id = $1', [k1.receivingBin])).rows[0]!.zone_id;
    await expect(rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, rcvZone)] })).rejects.toThrow(/rack_zone_invalid/);
    await expect(rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, k1.storageZone, { x: 49.5 })] })).rejects.toThrow(/rack_outside_warehouse/);
    await expect(rpc(db, manager, 'save_racks', { p_racks: [rack(k1.warehouseId, k1.storageZone, { levels_count: 31 })] })).rejects.toThrow(/rack_grid_out_of_range/);
    // Завідувач K1 не керує K2: RLS не дає вставити стелаж.
    const k2zone = (await db.query<{ id: string }>(`select id from zones where warehouse_id = $1 and type = 'storage'`, [k2.warehouseId])).rows[0]!.id;
    // Зона чужого складу для нього невидима (RLS), тож відмова приходить ще на перевірці зони.
    await expect(rpc(db, manager, 'save_racks', { p_racks: [rack(k2.warehouseId, k2zone)] })).rejects.toThrow(/rack_zone_invalid|row-level security/);
  });

  test('storekeeper cannot change the layout', async () => {
    const { db, k1, keeper } = await setup();
    await expect(rpc(db, keeper, 'save_racks', { p_racks: [rack(k1.warehouseId, k1.storageZone)] })).rejects.toThrow(/row-level security/);
  });
});

describe('zone protection', () => {
  test('type is immutable, service zones stay, storage zone only when empty', async () => {
    const { db, k1, manager, zoneB } = await setup();
    const upd = (sql: string, id: string) => asUser(db, manager, (tx) => tx.query(sql, [id]));
    await expect(upd(`update zones set type = 'defect' where id = $1`, zoneB)).rejects.toThrow(/zone_type_immutable/);
    const rcvZone = (await db.query<{ zone_id: string }>('select zone_id from bins where id = $1', [k1.receivingBin])).rows[0]!.zone_id;
    await expect(upd('update zones set deleted_at = now() where id = $1', rcvZone)).rejects.toThrow(/zone_not_deletable/);
    await expect(upd('update zones set deleted_at = now() where id = $1', k1.storageZone)).rejects.toThrow(/zone_not_empty/);
    await upd('update zones set deleted_at = now() where id = $1', zoneB);
    await expect(upd('delete from zones where id = $1', zoneB)).rejects.toThrow(/permission denied/);
  });
});

describe('save_floor_places', () => {
  const place = (warehouseId: string, zoneId: string, extra: Record<string, unknown> = {}) => ({
    warehouse_id: warehouseId, zone_id: zoneId, code: 'A-M01', x: 5, y: 5, width: 1.2, height: 0.8, ...extra,
  });
  const row = async (db: Db, id: string) =>
    (await db.query<any>('select code, label, zone_id, rack_id, is_active, x::float, y::float, width::float, height::float from bins where id = $1', [id])).rows[0];

  test('a place is an ordinary bin without a rack: gets a label, reaches phones, holds stock', async () => {
    const { db, k1, manager, keeper } = await setup();
    const res = await rpc(db, manager, 'save_floor_places', {
      p_places: [place(k1.warehouseId, k1.storageZone), place(k1.warehouseId, k1.storageZone, { code: ' A-M02 ', x: 6.2 })],
    });
    expect(res.places.map((p: any) => p.code)).toEqual(['A-M01', 'A-M02']);
    const id = res.places[0].id;
    expect(await row(db, id)).toMatchObject({ rack_id: null, zone_id: k1.storageZone, is_active: true, x: 5, y: 5, width: 1.2, height: 0.8 });

    const pulled = await rpc(db, keeper, 'pull_changes', { p_warehouse_id: k1.warehouseId, p_since: 0, p_limit: 5000 });
    expect(pulled.changes.find((c: any) => c.row.id === id)).toMatchObject({ table: 'bins', row: { code: 'A-M01', x: 5, y: 5 } });

    await stockOne(db, keeper, k1, id);
    expect((await db.query<{ qty: string }>('select qty from stock_balances where bin_id = $1', [id])).rows[0]!.qty).toBe(1);
  });

  test('moving and renaming keep the label; stock blocks another zone and removal, not a move inside the zone', async () => {
    const { db, k1, manager, keeper, zoneB } = await setup();
    const { places } = await rpc(db, manager, 'save_floor_places', { p_places: [place(k1.warehouseId, k1.storageZone)] });
    const { id, label } = places[0];
    await rpc(db, manager, 'save_floor_places', { p_places: [place(k1.warehouseId, zoneB, { id, code: 'B-M01', x: 22 })] });
    expect(await row(db, id)).toMatchObject({ code: 'B-M01', label, zone_id: zoneB, x: 22 });
    await stockOne(db, keeper, k1, id);
    await expect(rpc(db, manager, 'save_floor_places', { p_places: [place(k1.warehouseId, k1.storageZone, { id })] })).rejects.toThrow(/bin_has_stock/);
    await expect(asUser(db, manager, (tx) => tx.query('update bins set is_active = false where id = $1', [id]))).rejects.toThrow(/bin_has_stock/);
    await rpc(db, manager, 'save_floor_places', { p_places: [place(k1.warehouseId, zoneB, { id, code: 'B-M01', x: 24 })] });
    expect(await row(db, id)).toMatchObject({ zone_id: zoneB, x: 24 });
    await expect(asUser(db, manager, (tx) => tx.query('update zones set deleted_at = now() where id = $1', [zoneB]))).rejects.toThrow(/zone_not_empty/);
  });

  test('a removed place frees its code and can no longer be edited', async () => {
    const { db, k1, manager } = await setup();
    const save = (extra = {}) => rpc(db, manager, 'save_floor_places', { p_places: [place(k1.warehouseId, k1.storageZone, extra)] });
    const id = (await save()).places[0].id;
    await expect(save({ x: 7 })).rejects.toThrow(/bin_code_taken/);
    await expect(save({ code: 'A-01-1-1', x: 7 })).rejects.toThrow(/bin_code_taken/);
    await asUser(db, manager, (tx) => tx.query('update bins set is_active = false where id = $1', [id]));
    await save({ x: 7 });
    await expect(save({ id, code: 'A-M09' })).rejects.toThrow(/place_not_found/);
  });

  test('bad payloads, foreign bins and missing rights are refused; a batch is all or nothing', async () => {
    const { db, k1, k2, manager, keeper } = await setup();
    const save = (user: string, ...p: unknown[]) => rpc(db, user, 'save_floor_places', { p_places: p });
    const ok = place(k1.warehouseId, k1.storageZone);
    const rcvZone = (await db.query<{ id: string }>(`select id from zones where warehouse_id = $1 and type = 'receiving'`, [k1.warehouseId])).rows[0]!.id;
    await expect(save(manager)).rejects.toThrow(/layout_bad_payload/);
    await expect(save(manager, { ...ok, width: 0 })).rejects.toThrow(/layout_bad_payload/);
    await expect(save(manager, { ...ok, x: null })).rejects.toThrow(/layout_bad_payload/);
    await expect(save(manager, { ...ok, code: ' ' })).rejects.toThrow(/place_code_invalid/);
    await expect(save(manager, { ...ok, zone_id: rcvZone })).rejects.toThrow(/place_zone_invalid/);
    await expect(save(manager, { ...ok, x: 49.5 })).rejects.toThrow(/place_outside_warehouse/);
    // Комірку стелажа чи службової зони не перетворити на місце.
    await expect(save(manager, { ...ok, id: k1.bins[0] })).rejects.toThrow(/place_not_found/);
    await expect(save(manager, { ...ok, id: k1.receivingBin })).rejects.toThrow(/place_not_found/);
    await expect(save(manager, ok, { ...ok, code: 'A-M02', x: 49.5 })).rejects.toThrow(/place_outside_warehouse/);
    await expect(save(keeper, ok)).rejects.toThrow(/row-level security/);
    await expect(save(manager, place(k2.warehouseId, k2.storageZone))).rejects.toThrow(/place_zone_invalid|row-level security/);
    expect((await db.query(`select 1 from bins where code like 'A-M%'`)).rows).toHaveLength(0);

    const id = (await save(manager, ok)).places[0].id;
    await expect(save(keeper, { ...ok, id, x: 1 })).rejects.toThrow(/place_forbidden/);
    // Розташування — лише разом і лише без стелажа.
    await expect(db.query('update bins set x = 1, y = 1, width = 1, height = 1 where id = $1', [k1.bins[0]])).rejects.toThrow(/bins_place_geometry/);
    await expect(db.query('update bins set x = null where id = $1', [id])).rejects.toThrow(/bins_place_geometry/);
  });
});
