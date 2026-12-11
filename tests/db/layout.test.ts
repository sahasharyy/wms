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
