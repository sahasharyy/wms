// Спроби обійти правила з обліковим записом, який має лише частину прав (аудит 22.12.2026, міграція 0021).
import { beforeEach, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { PushResponse } from '@wms/core';
import { asUser, createDb, createUser, createWarehouse, rpc, type Db, type Fixture } from './harness';

let db: Db;
let k1: Fixture;
let k2: Fixture;
let keeper: string;
let manager: string;
let manager2: string;
let seq = 0;

beforeEach(async () => {
  seq = 0;
  db = await createDb();
  k1 = await createWarehouse(db, 'K1');
  k2 = await createWarehouse(db, 'K2', k1.products);
  keeper = await createUser(db, { warehouses: [[k1.warehouseId, 'storekeeper']] });
  manager = await createUser(db, { warehouses: [[k1.warehouseId, 'warehouse_manager']] });
  manager2 = await createUser(db, { warehouses: [[k2.warehouseId, 'warehouse_manager']] });
});

const movement = (user: string, m: Record<string, unknown>) => ({
  id: randomUUID(),
  product_id: k1.products[0],
  from_bin_id: null,
  to_bin_id: null,
  qty_base: 1,
  user_id: user,
  device_seq: ++seq,
  created_at_device: new Date().toISOString(),
  ...m,
});

const push = (user: string, device: string, movements: unknown[], extra: Record<string, unknown> = {}) =>
  rpc<PushResponse>(db, user, 'push_batch', {
    p_batch: { device_id: device, device_name: 'test', device_clock: new Date().toISOString(), movements, bin_counts: [], ...extra },
  });

const document = async (type: string, warehouse: string, status = 'open') =>
  (await db.query<{ id: string }>('insert into documents (type, warehouse_id, status) values ($1, $2, $3) returning id', [type, warehouse, status])).rows[0]!.id;

describe('чужий автор у пакеті', () => {
  test('комірник не отримує прав завідувача, приєднавшись до його телефона', async () => {
    const managerDevice = randomUUID();
    await push(manager, managerDevice, []);
    const adjustment = await document('adjustment', k1.warehouseId);
    const res = await push(keeper, managerDevice, [movement(manager, { to_bin_id: k1.bins[0], qty_base: 500, document_id: adjustment })]);
    expect(res.results[0]).toMatchObject({ status: 'rejected', error: 'external_receipt_not_in_receiving' });
  });

  test('чужим іменем не потрапити на склад без доступу', async () => {
    const device2 = randomUUID();
    await push(manager2, device2, []);
    const res = await push(keeper, device2, [movement(manager2, { to_bin_id: k2.receivingBin })]);
    expect(res.results[0]).toMatchObject({ status: 'rejected', error: 'no_access' });

    const inventory = await document('inventory', k2.warehouseId);
    const count = await push(keeper, device2, [], {
      bin_counts: [{ id: randomUUID(), document_id: inventory, bin_id: k2.bins[0], user_id: manager2, device_seq: ++seq, counted_at_device: new Date().toISOString(), lines: [] }],
    });
    expect(count.results[0]).toMatchObject({ status: 'rejected', error: 'no_access' });
  });

  test('передана черга: рух попереднього користувача телефона приймається в межах прав обох', async () => {
    const device = randomUUID();
    await push(manager, device, []);
    const res = await push(keeper, device, [movement(manager, { to_bin_id: k1.receivingBin })]);
    expect(res.results[0]!.status).toBe('accepted');
  });
});

describe('вимкнений завідувач', () => {
  test('із ще чинним токеном не змінює довідник і не бачить профілів', async () => {
    await db.query('update profiles set is_active = false where user_id = $1', [manager]);
    const changed = await asUser(db, manager, (tx) => tx.query(`update products set name = 'зіпсовано' where id = $1 returning id`, [k1.products[0]]));
    expect(changed.rows).toEqual([]);
    const seen = await asUser(db, manager, (tx) => tx.query<{ user_id: string }>('select user_id from profiles'));
    expect(seen.rows.map((r) => r.user_id)).toEqual([manager]);
    await expect(rpc(db, manager, 'create_unit_labels', { p_product_id: k1.products[0], p_count: 1 })).rejects.toThrow();
  });
});

describe('документи напряму, повз інтерфейс', () => {
  test('менеджер з продажу не створює відкритого замовлення чи замовлення від чужого імені', async () => {
    const sales = await createUser(db, { globalRole: 'sales_manager' });
    const insert = (cols: string, values: unknown[]) =>
      asUser(db, sales, (tx) =>
        tx.query(`insert into documents (type, warehouse_id, ${cols}) values ('shipment', $1, ${values.map((_, i) => `$${i + 2}`).join(', ')})`, [k1.warehouseId, ...values]),
      );
    await expect(insert('status', ['open'])).rejects.toThrow();
    await expect(insert('status, created_by', ['draft', manager])).rejects.toThrow();
    const ok = await rpc<{ status: string }>(db, sales, 'save_document', {
      p: { type: 'shipment', warehouse_id: k1.warehouseId, lines: [{ product_id: k1.products[0], qty_expected: 1 }] },
    });
    expect(ok.status).toBe('draft');
  });

  test('автор документа не підмінюється', async () => {
    const doc = await document('receipt', k1.warehouseId);
    await expect(asUser(db, manager, (tx) => tx.query('update documents set created_by = $2 where id = $1', [doc, keeper]))).rejects.toThrow();
  });

  test('відвантаження закривається лише зі списанням (complete_shipment)', async () => {
    const doc = await document('shipment', k1.warehouseId);
    await expect(asUser(db, manager, (tx) => tx.query(`update documents set status = 'done' where id = $1`, [doc]))).rejects.toThrow('use_complete_shipment');
    await rpc(db, manager, 'complete_shipment', { p_document_id: doc });
    const after = await db.query<{ status: string }>('select status from documents where id = $1', [doc]);
    expect(after.rows[0]!.status).toBe('done');
  });

  test('розбіжність закривається лише через resolve_discrepancies', async () => {
    await push(keeper, randomUUID(), [movement(keeper, { from_bin_id: k1.bins[0], to_bin_id: k1.bins[1] })]);
    const d = (await db.query<{ id: string }>('select id from discrepancies')).rows[0]!;
    await expect(
      asUser(db, manager, (tx) => tx.query(`update discrepancies set status = 'recount', resolved_by = $2 where id = $1`, [d.id, keeper])),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('збитий годинник телефона', () => {
  test.each(['1970-01-01T00:00:00Z', '2099-01-01T00:00:00Z'])('годинник %s не зупиняє відправлення черги', async (clock) => {
    const res = await push(keeper, randomUUID(), [movement(keeper, { to_bin_id: k1.receivingBin })], { device_clock: clock });
    expect(res.results[0]!.status).toBe('accepted');
  });

  test('завелика кількість відхиляється сама, решта пакета проходить', async () => {
    const res = await push(keeper, randomUUID(), [
      movement(keeper, { to_bin_id: k1.receivingBin, qty_base: 4820000000017 }),
      movement(keeper, { to_bin_id: k1.receivingBin }),
    ]);
    expect(res.results.map((r) => r.status)).toEqual(['rejected', 'accepted']);
  });
});

describe('час і сторно', () => {
  test('перерахунок «з майбутнього» не перекриває пізнішого', async () => {
    const inventory = await document('inventory', k1.warehouseId);
    const count = (counted: string, qty: number) =>
      push(keeper, randomUUID(), [], {
        bin_counts: [{ id: randomUUID(), document_id: inventory, bin_id: k1.bins[0], user_id: keeper, device_seq: ++seq, counted_at_device: counted, lines: [{ product_id: k1.products[0], qty }] }],
      });
    await count('2099-01-01T00:00:00Z', 9);
    await count(new Date(Date.now() + 1000).toISOString(), 4);
    const d = await db.query<{ actual: number }>(`select actual from discrepancies where cause = 'inventory' and status = 'open'`);
    expect(d.rows).toEqual([{ actual: 4 }]);
  });

  test('сторно приймається лише дзеркальне до свого руху', async () => {
    const device = randomUUID();
    const original = movement(keeper, { to_bin_id: k1.receivingBin, qty_base: 5 });
    const move = movement(keeper, { from_bin_id: k1.receivingBin, to_bin_id: k1.bins[0], qty_base: 5 });
    await push(keeper, device, [original, move]);
    const res = await push(keeper, device, [
      movement(keeper, { product_id: k1.products[1], from_bin_id: k1.bins[0], to_bin_id: k1.receivingBin, reverses_movement_id: move.id }),
      movement(keeper, { from_bin_id: k1.bins[0], to_bin_id: k1.receivingBin, qty_base: 6, reverses_movement_id: move.id }),
      movement(keeper, { from_bin_id: k1.bins[0], to_bin_id: k1.receivingBin, qty_base: 5, reverses_movement_id: move.id }),
    ]);
    expect(res.results.map((r) => [r.status, (r as { error?: string }).error])).toEqual([
      ['rejected', 'reversal_mismatch'],
      ['rejected', 'reversal_mismatch'],
      ['accepted', undefined],
    ]);
  });
});
