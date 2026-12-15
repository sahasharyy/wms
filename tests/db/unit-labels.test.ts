import { describe, expect, test } from 'vitest';
import { uuidv7, type PushResponse } from '@wms/core';
import { createDb, createUser, createWarehouse, rpc } from './harness';

async function setup() {
  const db = await createDb();
  const k1 = await createWarehouse(db, 'K1');
  const manager = await createUser(db, { warehouses: [[k1.warehouseId, 'warehouse_manager']] });
  const keeper = await createUser(db, { warehouses: [[k1.warehouseId, 'storekeeper']] });
  const [piece, box] = k1.products as [string, string];
  await db.query(`update products set storage_type = 'box' where id = $1`, [box]);
  await db.query(`update products set storage_type = 'piece' where id = $1`, [piece]);
  const device = crypto.randomUUID();
  let seq = 0;
  const push = async (moves: Array<{ product: string; from: string | null; to: string | null; qty: number; unit?: string; reason?: string }>) => {
    const r = await rpc<PushResponse>(db, keeper, 'push_batch', {
      p_batch: {
        device_id: device, device_name: 't', device_clock: new Date().toISOString(), bin_counts: [],
        movements: moves.map((m) => ({
          id: uuidv7(), product_id: m.product, from_bin_id: m.from, to_bin_id: m.to, qty_base: m.qty, document_id: null, reason: m.reason ?? null,
          reverses_movement_id: null, user_id: keeper, device_seq: ++seq, created_at_device: new Date().toISOString(),
          ...(m.unit ? { unit_code: m.unit } : {}),
        })),
      },
    });
    return r.results.map((x) => (x.status === 'rejected' ? x.error : x.status));
  };
  const labels = async (product: string, n: number) =>
    (await rpc<{ labels: Array<{ label: string }>; kind: string }>(db, manager, 'create_unit_labels', { p_product_id: product, p_count: n })).labels.map(
      (l) => l.label,
    );
  const unit = async (label: string) =>
    (await db.query<{ status: string; qty: number | null; bin_id: string | null; warehouse_id: string | null }>(
      'select status, qty, bin_id, warehouse_id from unit_labels where label = $1',
      [label],
    )).rows[0]!;
  const stock = async (product: string, bin: string) =>
    (await db.query<{ qty: number }>('select qty from stock_balances where product_id = $1 and bin_id = $2', [product, bin])).rows[0]?.qty ?? 0;
  return { db, k1, manager, keeper, piece, box, push, labels, unit, stock };
}

describe('унікальні наклейки', () => {
  test('друкує завідувач; комірник не може; тип — з картки товару', async () => {
    const { db, keeper, box, labels } = await setup();
    const codes = await labels(box, 3);
    expect(new Set(codes).size).toBe(3);
    const rows = await db.query<{ kind: string; status: string }>('select kind, status from unit_labels');
    expect(rows.rows.every((r) => r.kind === 'box' && r.status === 'printed')).toBe(true);
    await expect(rpc(db, keeper, 'create_unit_labels', { p_product_id: box, p_count: 1 })).rejects.toThrow(/labels_forbidden/);
  });

  test('товара немає на складі, доки наклейку не відскановано; коробка — з кількістю першого скану, двічі не приймається', async () => {
    const { k1, box, push, labels, unit, stock } = await setup();
    const [a] = await labels(box, 1);
    expect(await stock(box, k1.bins[0]!)).toBe(0);
    // Одразу на полицю зберігання, 24 шт у коробці.
    expect(await push([{ product: box, from: null, to: k1.bins[0]!, qty: 24, unit: a }])).toEqual(['accepted']);
    expect(await unit(a!)).toMatchObject({ status: 'in_stock', qty: 24, bin_id: k1.bins[0], warehouse_id: k1.warehouseId });
    expect(await stock(box, k1.bins[0]!)).toBe(24);
    // Та сама коробка вдруге (інший телефон офлайн) — відхилено, облік не змінився.
    expect(await push([{ product: box, from: null, to: k1.bins[1]!, qty: 24, unit: a }])).toEqual(['unit_already_received']);
    expect(await stock(box, k1.bins[1]!)).toBe(0);
  });

  test('штука — лише 1; чужий товар і невідома наклейка відхиляються; не в зону відвантаження', async () => {
    const { k1, piece, box, push, labels } = await setup();
    const [p1, p2] = await labels(piece, 2);
    expect(await push([{ product: piece, from: null, to: k1.receivingBin, qty: 2, unit: p1 }])).toEqual(['unit_qty_mismatch']);
    expect(await push([{ product: box, from: null, to: k1.receivingBin, qty: 1, unit: p1 }])).toEqual(['unit_product_mismatch']);
    expect(await push([{ product: piece, from: null, to: k1.receivingBin, qty: 1, unit: 'ZZZZZZZZ' }])).toEqual(['unit_not_found']);
    expect(await push([{ product: piece, from: null, to: k1.shippingBin, qty: 1, unit: p2 }])).toEqual(['unit_receipt_zone']);
    expect(await push([{ product: piece, from: null, to: k1.receivingBin, qty: 1, unit: p1 }])).toEqual(['accepted']);
  });

  test('переміщення цілою коробкою з її комірки; вивантаження з полиці; повторне вивантаження відхиляється', async () => {
    const { k1, box, push, labels, unit, stock } = await setup();
    const [a] = await labels(box, 1);
    await push([{ product: box, from: null, to: k1.receivingBin, qty: 10, unit: a }]);
    expect(await push([{ product: box, from: k1.bins[0]!, to: k1.bins[1]!, qty: 10, unit: a }])).toEqual(['unit_not_in_bin']);
    expect(await push([{ product: box, from: k1.receivingBin, to: k1.bins[1]!, qty: 4, unit: a }])).toEqual(['unit_qty_mismatch']);
    expect(await push([{ product: box, from: k1.receivingBin, to: k1.bins[1]!, qty: 10, unit: a }])).toEqual(['accepted']);
    expect(await unit(a!)).toMatchObject({ bin_id: k1.bins[1] });
    expect(await push([{ product: box, from: k1.bins[1]!, to: null, qty: 10, unit: a }])).toEqual(['accepted']);
    expect(await unit(a!)).toMatchObject({ status: 'shipped', bin_id: null, warehouse_id: null });
    expect(await stock(box, k1.bins[1]!)).toBe(0);
    expect(await push([{ product: box, from: k1.bins[1]!, to: null, qty: 10, unit: a }])).toEqual(['unit_not_in_bin']);
    // Без наклейки списання з полиці, як і раніше, заборонене.
    expect(await push([{ product: box, from: k1.bins[1]!, to: null, qty: 1 }])).toEqual(['writeoff_not_from_shipping']);
  });

  test('повернення: лише вивантаженої наклейки і лише явно; коробку перераховують; штука — 1', async () => {
    const { k1, piece, box, push, labels, unit, stock } = await setup();
    const [a, b] = await labels(box, 2);
    const [p] = await labels(piece, 1);
    await push([{ product: box, from: null, to: k1.bins[0]!, qty: 12, unit: a }]);
    await push([{ product: piece, from: null, to: k1.bins[0]!, qty: 1, unit: p }]);
    // Не вивантажена (на складі чи ще не прийнята) — повернути не можна.
    expect(await push([{ product: box, from: null, to: k1.bins[1]!, qty: 12, unit: a, reason: 'unit_returned' }])).toEqual(['unit_not_shipped']);
    expect(await push([{ product: box, from: null, to: k1.bins[1]!, qty: 3, unit: b, reason: 'unit_returned' }])).toEqual(['unit_not_shipped']);
    await push([{ product: box, from: k1.bins[0]!, to: null, qty: 12, unit: a }, { product: piece, from: k1.bins[0]!, to: null, qty: 1, unit: p }]);
    // Звичайне «прийняття» вивантаженої — як і раніше, відмова.
    expect(await push([{ product: box, from: null, to: k1.bins[1]!, qty: 12, unit: a }])).toEqual(['unit_already_received']);
    expect(await push([{ product: box, from: null, to: k1.shippingBin, qty: 9, unit: a, reason: 'unit_returned' }])).toEqual(['unit_receipt_zone']);
    expect(await push([{ product: piece, from: null, to: k1.bins[1]!, qty: 2, unit: p, reason: 'unit_returned' }])).toEqual(['unit_qty_mismatch']);
    // Повернулось 9 із 12.
    expect(await push([{ product: box, from: null, to: k1.bins[1]!, qty: 9, unit: a, reason: 'unit_returned' }])).toEqual(['accepted']);
    expect(await unit(a!)).toMatchObject({ status: 'in_stock', qty: 9, bin_id: k1.bins[1], warehouse_id: k1.warehouseId });
    expect(await stock(box, k1.bins[1]!)).toBe(9);
    // Повернуту коробку можна знову вивантажити — цілою новою кількістю.
    expect(await push([{ product: box, from: k1.bins[1]!, to: null, qty: 9, unit: a }])).toEqual(['accepted']);
    expect(await push([{ product: box, from: null, to: k1.receivingBin, qty: 9, unit: a, reason: 'unit_returned' }])).toEqual(['accepted']);
  });

  test('інвентаризація: затверджена нестача робить невідскановані наклейки втраченими; знайдену приймають знову', async () => {
    const { db, k1, manager, keeper, box, push, labels, unit, stock } = await setup();
    const [a, b, c] = await labels(box, 3);
    const shelf = k1.bins[0]!;
    await push([
      { product: box, from: null, to: shelf, qty: 10, unit: a },
      { product: box, from: null, to: shelf, qty: 10, unit: b },
      { product: box, from: null, to: shelf, qty: 10, unit: c },
    ]);
    const doc = (await rpc<{ id: string }>(db, manager, 'create_inventory', { p: { warehouse_id: k1.warehouseId } })).id;
    let seq = 1000;
    const count = async (qty: number, codes: string[] | undefined, bin = shelf) => {
      const r = await rpc<PushResponse>(db, keeper, 'push_batch', {
        p_batch: {
          device_id: crypto.randomUUID(), device_name: 'inv', device_clock: new Date().toISOString(), movements: [],
          bin_counts: [{
            id: uuidv7(), document_id: doc, bin_id: bin, user_id: keeper, device_seq: ++seq, counted_at_device: new Date().toISOString(),
            lines: [{ product_id: box, qty }], ...(codes ? { unit_codes: codes } : {}),
          }],
        },
      });
      expect(r.results[0]!.status).toBe('accepted');
    };
    const approve = async (expected = 1) => {
      const ids = (await db.query<{ id: string }>(`select id from discrepancies where status = 'open' and product_id = $1`, [box])).rows.map((r) => r.id);
      expect(ids.length).toBe(expected);
      return rpc<{ lost_units: number }>(db, manager, 'resolve_discrepancies', { p_ids: `{${ids.join(',')}}`, p_decision: 'approve' });
    };

    // Перерахунок старої версії (без списку наклейок): нестача затверджується, наклейки не чіпаємо.
    await count(25, undefined);
    expect((await approve()).lost_units).toBe(0);
    expect(await stock(box, shelf)).toBe(25);
    expect((await unit(c!)).status).toBe('in_stock');

    // Знайшли лише коробки a і b (у b — 15 після попереднього коригування, перераховано 20): нестача 5 → c втрачена.
    await count(20, [a!.toLowerCase(), b!]);
    expect((await approve()).lost_units).toBe(1);
    expect(await stock(box, shelf)).toBe(20);
    expect(await unit(c!)).toMatchObject({ status: 'lost', bin_id: null, warehouse_id: null });
    expect((await unit(a!)).status).toBe('in_stock');
    // Втрачену не вивантажити й не перемістити.
    expect(await push([{ product: box, from: shelf, to: null, qty: 10, unit: c }])).toEqual(['unit_not_in_bin']);
    // Знайшли: приймається знову з перерахованою кількістю.
    expect(await push([{ product: box, from: null, to: shelf, qty: 8, unit: c }])).toEqual(['accepted']);
    expect(await unit(c!)).toMatchObject({ status: 'in_stock', qty: 8, bin_id: shelf });
    expect(await stock(box, shelf)).toBe(28);

    // Коробку d поклали не на ту полицю: на shelf її не знайшли, зате порахували в сусідній комірці.
    const [d] = await labels(box, 1);
    await push([{ product: box, from: null, to: shelf, qty: 10, unit: d }]);
    await count(10, [d!], k1.bins[1]!);
    await count(28, [a!, b!, c!]);
    expect((await approve(2)).lost_units).toBe(0);
    expect((await unit(d!)).status).toBe('in_stock');
    // Комірка порожня — усі її наклейки втрачені, навіть без сканів (крім d, порахованої поруч).
    await count(0, undefined);
    expect((await approve()).lost_units).toBe(3);
    expect((await unit(a!)).status).toBe('lost');
    expect((await unit(d!)).status).toBe('in_stock');
  });

  test('телефон отримує наклейки свого складу, включно з вивантаженими', async () => {
    const { db, k1, keeper, box, push, labels } = await setup();
    const [a, b] = await labels(box, 2);
    await push([{ product: box, from: null, to: k1.bins[0]!, qty: 5, unit: a }]);
    await push([{ product: box, from: null, to: k1.bins[0]!, qty: 6, unit: b }]);
    const before = await rpc<{ cursor: number }>(db, keeper, 'pull_changes', { p_warehouse_id: k1.warehouseId, p_since: 0, p_limit: 5000 });
    await push([{ product: box, from: k1.bins[0]!, to: null, qty: 5, unit: a }]);
    const after = await rpc<{ changes: Array<{ table: string; row: { label: string; status: string } }> }>(db, keeper, 'pull_changes', {
      p_warehouse_id: k1.warehouseId, p_since: before.cursor, p_limit: 5000,
    });
    expect(after.changes.filter((c) => c.table === 'unit_labels').map((c) => [c.row.label, c.row.status])).toEqual([[a, 'shipped']]);
    const all = await rpc<{ changes: Array<{ table: string; row: { label: string } }> }>(db, keeper, 'pull_changes', { p_warehouse_id: k1.warehouseId, p_since: 0, p_limit: 5000 });
    expect(all.changes.filter((c) => c.table === 'unit_labels').map((c) => c.row.label).sort()).toEqual([a, b].sort());
  });
});
