import { describe, expect, test } from 'vitest';
import { uuidv7, type PushResponse } from '@wms/core';
import { createDb, createUser, createWarehouse, rpc, type Db } from './harness';

async function setup() {
  const db = await createDb();
  const k1 = await createWarehouse(db, 'K1');
  const manager = await createUser(db, { name: 'Завідувач K1', warehouses: [[k1.warehouseId, 'warehouse_manager']] });
  const keeper = await createUser(db, { name: 'Комірник K1', warehouses: [[k1.warehouseId, 'storekeeper']] });
  const phone = crypto.randomUUID();
  let seq = 0;
  const batch = async (movements: unknown[], bin_counts: unknown[]) => {
    const r = await rpc<PushResponse>(db, keeper, 'push_batch', {
      p_batch: { device_id: phone, device_name: 't', device_clock: new Date().toISOString(), movements, bin_counts },
    });
    const bad = r.results.filter((x) => x.status === 'rejected');
    if (bad.length) throw new Error(JSON.stringify(bad));
  };
  const move = (product: string, from: string | null, to: string | null, qty: number, at = new Date()) => ({
    id: uuidv7(), product_id: product, from_bin_id: from, to_bin_id: to, qty_base: qty, document_id: null, reason: null,
    reverses_movement_id: null, user_id: keeper, device_seq: ++seq, created_at_device: at.toISOString(),
  });
  const count = (doc: string, bin: string, lines: Array<[string, number]>, at = new Date()) => ({
    id: uuidv7(), document_id: doc, bin_id: bin, user_id: keeper, device_seq: ++seq, counted_at_device: at.toISOString(),
    lines: lines.map(([product_id, qty]) => ({ product_id, qty })),
  });
  /** Товар на полиці через приймання. */
  const stock = (product: string, bin: string, qty: number) => batch([move(product, null, k1.receivingBin, qty), move(product, k1.receivingBin, bin, qty)], []);
  return { db, k1, manager, keeper, batch, move, count, stock };
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (e) {
    const err = e as { message: string; code?: string };
    return `${err.code ?? ''} ${err.message}`;
  }
  return 'ok';
}

const discrepancies = async (db: Db) =>
  (
    await db.query<{ id: string; product_id: string; bin_id: string; expected: number; actual: number | null; cause: string; status: string }>(
      'select id, product_id, bin_id, expected, actual, cause, status from discrepancies order by created_at, product_id',
    )
  ).rows;
const balance = async (db: Db, product: string, bin: string) =>
  (await db.query<{ qty: number }>('select qty from stock_balances where product_id = $1 and bin_id = $2', [product, bin])).rows[0]?.qty ?? 0;
const arr = (ids: string[]) => `{${ids.join(',')}}`;

describe('inventory', () => {
  test('завдання: обсяг лише свого складу, список артикулів — позиції без кількості', async () => {
    const { db, k1, manager, keeper } = await setup();
    const other = await createWarehouse(db, 'K2', k1.products);
    expect(await failure(rpc(db, keeper, 'create_inventory', { p: { warehouse_id: k1.warehouseId } }))).toMatch(/WM035/);
    expect(await failure(rpc(db, manager, 'create_inventory', { p: { warehouse_id: k1.warehouseId, scope_zone_id: other.storageZone } }))).toMatch(/WM044/);
    const r = await rpc<{ id: string; number: string }>(db, manager, 'create_inventory', {
      p: { warehouse_id: k1.warehouseId, scope_zone_id: k1.storageZone, product_ids: [k1.products[0], k1.products[0], k1.products[1]] },
    });
    expect(r.number).toMatch(/^ІН-K1-\d\d-00001$/);
    const lines = await db.query<{ qty_expected: number | null }>('select qty_expected from document_lines where document_id = $1', [r.id]);
    expect(lines.rows).toEqual([{ qty_expected: null }, { qty_expected: null }]);
  });

  test('перерахунок: розбіжність на момент перерахунку; рухи після нього не впливають; діє останній', async () => {
    const { db, k1, manager, batch, move, count, stock } = await setup();
    const [p1, p2] = k1.products as [string, string];
    const [b1, b2] = k1.bins as [string, string];
    await stock(p1, b1, 10);
    const doc = (await rpc<{ id: string }>(db, manager, 'create_inventory', { p: { warehouse_id: k1.warehouseId } })).id;

    // Пораховано 8 p1 і 1 p2 (якого за обліком немає); після перерахунку з комірки забрали 3 — на розбіжність не впливає.
    const t0 = new Date(Date.now() - 60_000);
    await batch([], [count(doc, b1, [[p1, 8], [p2, 1]], t0)]);
    await batch([move(p1, b1, b2, 3)], []);
    expect((await discrepancies(db)).map((d) => [d.product_id, d.expected, d.actual, d.cause, d.status])).toEqual(
      [[p1, 10, 8, 'inventory', 'open'], [p2, 0, 1, 'inventory', 'open']].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );

    // Повторний перерахунок замінює відкриті розбіжності; старіший (запізнілий) — нічого не змінює.
    await batch([], [count(doc, b1, [[p1, 7]], new Date())]);
    expect((await discrepancies(db)).map((d) => [d.product_id, d.expected, d.actual])).toEqual([]);
    await batch([], [count(doc, b1, [[p1, 1]], new Date(Date.now() - 3_600_000))]);
    expect(await discrepancies(db)).toEqual([]);
  });

  test('рішення: на повторний, затвердити (коригування рухами), від’ємний залишок — до нуля', async () => {
    const { db, k1, manager, keeper, batch, move, count, stock } = await setup();
    const [p1, p2] = k1.products as [string, string];
    const [b1, b2] = k1.bins as [string, string];
    await stock(p1, b1, 10);
    const doc = (await rpc<{ id: string }>(db, manager, 'create_inventory', { p: { warehouse_id: k1.warehouseId } })).id;
    await batch([], [count(doc, b1, [[p1, 6]], new Date(Date.now() - 1000))]);
    const [d1] = await discrepancies(db);

    expect(await failure(rpc(db, keeper, 'resolve_discrepancies', { p_ids: arr([d1!.id]), p_decision: 'approve' }))).toMatch(/WM035/);
    await rpc(db, manager, 'resolve_discrepancies', { p_ids: arr([d1!.id]), p_decision: 'recount' });
    expect((await discrepancies(db))[0]!.status).toBe('recount');
    await batch([], [count(doc, b1, [[p1, 6]])]);
    const [d2] = await discrepancies(db);
    expect([d2!.status, d2!.expected, d2!.actual]).toEqual(['open', 10, 6]);

    const r = await rpc<{ number: string; movements: number }>(db, manager, 'resolve_discrepancies', { p_ids: arr([d2!.id]), p_decision: 'approve', p_note: 'Акт 3' });
    expect(r.number).toMatch(/^КГ-K1-/);
    expect(r.movements).toBe(1);
    expect(await balance(db, p1, b1)).toBe(6);
    expect(await failure(rpc(db, manager, 'resolve_discrepancies', { p_ids: arr([d2!.id]), p_decision: 'reject' }))).toMatch(/WM045/);

    // Від'ємний залишок (узяли більше, ніж було) — затвердження доводить до нуля.
    await batch([move(p2, b2, k1.shippingBin, 4)], []);
    const neg = (await discrepancies(db)).find((d) => d.cause === 'negative_balance')!;
    await rpc(db, manager, 'resolve_discrepancies', { p_ids: arr([neg.id]), p_decision: 'approve' });
    expect(await balance(db, p2, b2)).toBe(0);
    expect((await db.query<{ n: number }>('select count(*)::int as n from stock_balance_mismatches()')).rows[0]!.n).toBe(0);
  });

  test('телефон отримує розбіжності, перерахунки відкритої інвентаризації і видалення', async () => {
    const { db, k1, manager, keeper, batch, count, stock } = await setup();
    const [p1] = k1.products as [string];
    const [b1] = k1.bins as [string];
    await stock(p1, b1, 5);
    const doc = (await rpc<{ id: string }>(db, manager, 'create_inventory', { p: { warehouse_id: k1.warehouseId } })).id;
    await batch([], [count(doc, b1, [[p1, 4]], new Date(Date.now() - 1000))]);
    type Pull = { cursor: number; changes: Array<{ table: string; row: Record<string, unknown> }> };
    const first = await rpc<Pull>(db, keeper, 'pull_changes', { p_warehouse_id: k1.warehouseId, p_since: 0 });
    const dis = first.changes.filter((c) => c.table === 'discrepancies');
    expect(dis.map((c) => c.row.actual)).toEqual([4]);
    expect(first.changes.filter((c) => c.table === 'inventory_bin_counts').map((c) => [c.row.bin_id, c.row.document_id])).toEqual([[b1, doc]]);
    await batch([], [count(doc, b1, [[p1, 5]])]);
    const next = await rpc<Pull>(db, keeper, 'pull_changes', { p_warehouse_id: k1.warehouseId, p_since: first.cursor });
    expect(next.changes.filter((c) => c.table === 'deleted').map((c) => c.row)).toEqual([{ table: 'discrepancies', id: dis[0]!.row.id }]);
  });
});
