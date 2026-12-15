import { describe, expect, test } from 'vitest';
import { uuidv7, type PushResponse } from '@wms/core';
import { createDb, createUser, createWarehouse, rpc, type Db } from './harness';

async function setup() {
  const db = await createDb();
  const k1 = await createWarehouse(db, 'K1');
  const k2 = await createWarehouse(db, 'K2', k1.products);
  const manager = await createUser(db, { name: 'Завідувач K1', warehouses: [[k1.warehouseId, 'warehouse_manager']] });
  const keeper1 = await createUser(db, { name: 'Комірник K1', warehouses: [[k1.warehouseId, 'storekeeper']] });
  const keeper2 = await createUser(db, { name: 'Комірник K2', warehouses: [[k2.warehouseId, 'storekeeper']] });
  let seq = 0;
  const push = async (user: string, moves: Array<{ product: string; from: string | null; to: string | null; qty: number; doc?: string }>) => {
    const r = await rpc<PushResponse>(db, user, 'push_batch', {
      p_batch: {
        device_id: crypto.randomUUID(),
        device_name: 'test',
        device_clock: new Date().toISOString(),
        bin_counts: [],
        movements: moves.map((m) => ({
          id: uuidv7(), product_id: m.product, from_bin_id: m.from, to_bin_id: m.to, qty_base: m.qty, document_id: m.doc ?? null,
          reason: null, reverses_movement_id: null, user_id: user, device_seq: ++seq, created_at_device: new Date().toISOString(),
        })),
      },
    });
    return r.results;
  };
  return { db, k1, k2, manager, keeper1, keeper2, push };
}

const save = (db: Db, user: string, p: Record<string, unknown>) => rpc<{ id: string; number: string; status: string }>(db, user, 'save_document', { p });

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (e) {
    const err = e as { message: string; code?: string };
    return `${err.code ?? ''} ${err.message}`;
  }
  return 'ok';
}

describe('inter-warehouse transfers', () => {
  test('документ: отримувач обовʼязковий і інший; номер МП; відкритий одразу', async () => {
    const { db, k1, k2, manager } = await setup();
    const [p1] = k1.products as [string];
    const line = [{ product_id: p1, qty_expected: 5 }];
    expect(await failure(save(db, manager, { warehouse_id: k1.warehouseId, type: 'inter_transfer', lines: line }))).toMatch(/WM043/);
    expect(await failure(save(db, manager, { warehouse_id: k1.warehouseId, type: 'inter_transfer', counterpart_warehouse_id: k1.warehouseId, lines: line }))).toMatch(/WM043/);
    expect(await failure(save(db, manager, { warehouse_id: k1.warehouseId, type: 'inter_transfer', counterpart_warehouse_id: k2.warehouseId, lines: [{ product_id: p1, qty_expected: null }] }))).toMatch(/WM042/);
    const doc = await save(db, manager, { warehouse_id: k1.warehouseId, type: 'inter_transfer', counterpart_warehouse_id: k2.warehouseId, lines: line });
    expect(doc.number).toMatch(/^МП-K1-\d\d-00001$/);
    expect(doc.status).toBe('open');
    const row = await db.query<{ counterpart_warehouse_id: string }>('select counterpart_warehouse_id from documents where id = $1', [doc.id]);
    expect(row.rows[0]!.counterpart_warehouse_id).toBe(k2.warehouseId);
  });

  test('два кроки через «В дорозі»: відправлено, у дорозі, прийнято', async () => {
    const { db, k1, k2, manager, keeper1, keeper2, push } = await setup();
    const [p1] = k1.products as [string];
    const doc = await save(db, manager, { warehouse_id: k1.warehouseId, type: 'inter_transfer', counterpart_warehouse_id: k2.warehouseId, lines: [{ product_id: p1, qty_expected: 10 }] });
    await push(keeper1, [{ product: p1, from: null, to: k1.receivingBin, qty: 10 }]);
    await push(keeper1, [{ product: p1, from: k1.receivingBin, to: k1.shippingBin, qty: 10 }]);

    // Без документа між складами не можна.
    const bad = await push(keeper1, [{ product: p1, from: k1.shippingBin, to: k2.transitBin, qty: 1 }]);
    expect(bad[0]).toMatchObject({ status: 'rejected', error: 'cross_warehouse_requires_transfer' });

    expect((await push(keeper1, [{ product: p1, from: k1.shippingBin, to: k2.transitBin, qty: 8, doc: doc.id }]))[0]!.status).toBe('accepted');
    const progress = async () =>
      (await db.query<{ qty_expected: number; dispatched: number; received: number }>('select qty_expected, dispatched, received from transfer_progress where document_id = $1', [doc.id])).rows;
    expect(await progress()).toEqual([{ qty_expected: 10, dispatched: 8, received: 0 }]);
    const transit = await db.query<{ qty: number }>('select qty from stock_balances where bin_id = $1', [k2.transitBin]);
    expect(transit.rows).toEqual([{ qty: 8 }]);

    // Комірник відправника не може прийняти на чужому складі; комірник отримувача — може.
    expect((await push(keeper1, [{ product: p1, from: k2.transitBin, to: k2.receivingBin, qty: 8, doc: doc.id }]))[0]).toMatchObject({ status: 'rejected', error: 'no_access' });
    expect((await push(keeper2, [{ product: p1, from: k2.transitBin, to: k2.receivingBin, qty: 6, doc: doc.id }]))[0]!.status).toBe('accepted');
    expect(await progress()).toEqual([{ qty_expected: 10, dispatched: 8, received: 6 }]);
    // Документ бачать обидва склади.
    const seen = await rpc<{ changes: Array<{ table: string; row: { id: string } }> }>(db, keeper2, 'pull_changes', { p_warehouse_id: k2.warehouseId, p_since: 0 });
    expect(seen.changes.some((c) => c.table === 'documents' && c.row.id === doc.id)).toBe(true);
  });
});
