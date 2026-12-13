import { describe, expect, test } from 'vitest';
import { uuidv7, type PushResponse } from '@wms/core';
import { createDb, createUser, createWarehouse, rpc } from './harness';

describe('warehouse_change_marker (автооновлення адмінки)', () => {
  test('росте від руху на своєму складі, не реагує на чужий склад; чужий склад — відмова', async () => {
    const db = await createDb();
    const k1 = await createWarehouse(db, 'K1');
    const k2 = await createWarehouse(db, 'K2');
    const manager = await createUser(db, { warehouses: [[k1.warehouseId, 'warehouse_manager']] });
    const keeper1 = await createUser(db, { warehouses: [[k1.warehouseId, 'storekeeper']] });
    const keeper2 = await createUser(db, { warehouses: [[k2.warehouseId, 'storekeeper']] });
    const marker = async () => Number(await rpc(db, manager, 'warehouse_change_marker', { p_warehouse_id: k1.warehouseId }));
    let seq = 0;
    const receive = async (user: string, wh: typeof k1) => {
      const r = await rpc<PushResponse>(db, user, 'push_batch', {
        p_batch: {
          device_id: crypto.randomUUID(), device_name: 't', device_clock: new Date().toISOString(), bin_counts: [],
          movements: [{
            id: uuidv7(), product_id: wh.products[0], from_bin_id: null, to_bin_id: wh.receivingBin, qty_base: 3, document_id: null,
            reason: null, reverses_movement_id: null, user_id: user, device_seq: ++seq, created_at_device: new Date().toISOString(),
          }],
        },
      });
      expect(r.results[0]!.status).toBe('accepted');
    };

    const m0 = await marker();
    expect(m0).toBeGreaterThan(0);
    expect(await marker()).toBe(m0);
    await receive(keeper2, k2);
    expect(await marker()).toBe(m0);
    await receive(keeper1, k1);
    const m1 = await marker();
    expect(m1).toBeGreaterThan(m0);
    await expect(rpc(db, manager, 'warehouse_change_marker', { p_warehouse_id: k2.warehouseId })).rejects.toThrow(/no_access/);
  });
});
