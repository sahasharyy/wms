import { describe, expect, test } from 'vitest';
import { uuidv7, type PushResponse } from '@wms/core';
import { createDb, createUser, createWarehouse, rpc, type Db } from './harness';

async function setup() {
  const db = await createDb();
  const k1 = await createWarehouse(db, 'K1');
  const manager = await createUser(db, { name: 'Завідувач K1', warehouses: [[k1.warehouseId, 'warehouse_manager']] });
  const keeper = await createUser(db, { name: 'Комірник K1', warehouses: [[k1.warehouseId, 'storekeeper']] });
  const sales = await createUser(db, { name: 'Менеджер', globalRole: 'sales_manager' });
  const phone = crypto.randomUUID();
  let seq = 0;
  /** Рухи від комірника з одного телефона. */
  const push = async (moves: Array<{ product: string; from: string | null; to: string | null; qty: number; doc?: string }>) => {
    const r = await rpc<PushResponse>(db, keeper, 'push_batch', {
      p_batch: {
        device_id: phone,
        device_name: 'test',
        device_clock: new Date().toISOString(),
        bin_counts: [],
        movements: moves.map((m) => ({
          id: uuidv7(),
          product_id: m.product,
          from_bin_id: m.from,
          to_bin_id: m.to,
          qty_base: m.qty,
          document_id: m.doc ?? null,
          reason: null,
          reverses_movement_id: null,
          user_id: keeper,
          device_seq: ++seq,
          created_at_device: new Date().toISOString(),
        })),
      },
    });
    const bad = r.results.filter((x) => x.status === 'rejected');
    if (bad.length) throw new Error(JSON.stringify(bad));
  };
  /** Товар на полиці: приймання в RCV і переміщення в комірку. */
  const stock = async (product: string, bin: string, qty: number) => {
    await push([{ product, from: null, to: k1.receivingBin, qty }]);
    await push([{ product, from: k1.receivingBin, to: bin, qty }]);
  };
  return { db, k1, manager, keeper, sales, push, stock };
}

type Saved = { id: string; number: string; status: string };
const save = (db: Db, user: string, p: Record<string, unknown>) => rpc<Saved>(db, user, 'save_document', { p });
const release = (db: Db, user: string, id: string) =>
  rpc<{ status: string; shortages: Array<{ product_id: string; missing: number }> }>(db, user, 'release_shipment', { p_document_id: id });

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (e) {
    const err = e as { message: string; code?: string };
    return `${err.code ?? ''} ${err.message}`;
  }
  return 'ok';
}

const reservations = async (db: Db, doc: string) =>
  (
    await db.query<{ product_id: string; bin_id: string; qty: number }>(
      `select r.product_id, r.bin_id, r.qty from reservations r where document_id = $1 order by bin_route_key(r.bin_id), r.product_id`,
      [doc],
    )
  ).rows;

const available = async (db: Db, product: string, bin: string) =>
  (await db.query<{ available: number }>('select available from stock_available where product_id = $1 and bin_id = $2', [product, bin])).rows[0]
    ?.available;

describe('shipments', () => {
  test('замовлення: створює менеджер з продажу чернеткою, правити може лише свою чернетку; кількість обовʼязкова', async () => {
    const { db, k1, manager, sales } = await setup();
    const [p1] = k1.products as [string];
    expect(await failure(save(db, sales, { warehouse_id: k1.warehouseId, type: 'shipment', lines: [{ product_id: p1, qty_expected: null }] }))).toMatch(
      /WM042/,
    );
    expect(await failure(save(db, sales, { warehouse_id: k1.warehouseId, lines: [] }))).toMatch(/WM035/); // приймання — ні
    const doc = await save(db, sales, { warehouse_id: k1.warehouseId, type: 'shipment', external_ref: 'Замовлення 15', lines: [{ product_id: p1, qty_expected: 4 }] });
    expect(doc.number).toMatch(/^ВД-K1-\d\d-00001$/);
    expect(doc.status).toBe('draft');
    await save(db, sales, { id: doc.id, lines: [{ product_id: p1, qty_expected: 6 }] });

    // Інший менеджер з продажу — ні; після формування листа відбору автор теж — ні.
    const other = await createUser(db, { name: 'Інший менеджер', globalRole: 'sales_manager' });
    expect(await failure(save(db, other, { id: doc.id, lines: [] }))).toMatch(/WM035/);
    expect(await failure(release(db, sales, doc.id))).toMatch(/WM035/);
    await release(db, manager, doc.id);
    expect(await failure(save(db, sales, { id: doc.id, lines: [] }))).toMatch(/WM035/);
  });

  test('лист відбору: за маршрутом, з доступного залишку; другий лист бачить лише незарезервоване', async () => {
    const { db, k1, manager, stock } = await setup();
    const [p1, p2] = k1.products as [string, string];
    const [b11, b12, b13, b21] = k1.bins as [string, string, string, string];
    await stock(p1, b21, 10); // рівень 2 — пізніше в маршруті
    await stock(p1, b12, 3);
    await stock(p1, b13, 4);
    await stock(p2, b11, 5);

    const a = await save(db, manager, { warehouse_id: k1.warehouseId, type: 'shipment', lines: [{ product_id: p1, qty_expected: 9 }, { product_id: p2, qty_expected: 2 }] });
    const ra = await release(db, manager, a.id);
    expect(ra.shortages).toEqual([]);
    expect(await reservations(db, a.id)).toEqual([
      { product_id: p2, bin_id: b11, qty: 2 },
      { product_id: p1, bin_id: b12, qty: 3 },
      { product_id: p1, bin_id: b13, qty: 4 },
      { product_id: p1, bin_id: b21, qty: 2 },
    ]);
    expect(await available(db, p1, b21)).toBe(8);

    const b = await save(db, manager, { warehouse_id: k1.warehouseId, type: 'shipment', lines: [{ product_id: p1, qty_expected: 12 }] });
    const rb = await release(db, manager, b.id);
    expect(await reservations(db, b.id)).toEqual([{ product_id: p1, bin_id: b21, qty: 8 }]);
    expect(rb.shortages).toEqual([{ product_id: p1, missing: 4 }]);

    // Скасування першого знімає його резерв — повторне формування другого добирає.
    await db.query(`update documents set status = 'cancelled' where id = $1`, [a.id]);
    expect(await reservations(db, a.id)).toEqual([]);
    const rb2 = await release(db, manager, b.id);
    expect(rb2.shortages).toEqual([]);
    expect((await reservations(db, b.id)).reduce((s, r) => s + r.qty, 0)).toBe(12);
  });

  test('відбір у зону відвантаження зменшує резерв; списання з SHP і поступ', async () => {
    const { db, k1, manager, push, stock } = await setup();
    const [p1] = k1.products as [string];
    const [b11, b12] = k1.bins as [string, string];
    await stock(p1, b11, 5);
    await stock(p1, b12, 5);
    const doc = await save(db, manager, { warehouse_id: k1.warehouseId, type: 'shipment', lines: [{ product_id: p1, qty_expected: 7 }] });
    await release(db, manager, doc.id);

    await push([{ product: p1, from: b11, to: k1.shippingBin, qty: 3, doc: doc.id }]);
    expect(await reservations(db, doc.id)).toEqual([
      { product_id: p1, bin_id: b11, qty: 2 },
      { product_id: p1, bin_id: b12, qty: 2 },
    ]);
    // Доступне в комірці не змінюється від відбору власного резерву: 5−3 залишку, 2 у резерві.
    expect(await available(db, p1, b11)).toBe(0);
    await push([
      { product: p1, from: b11, to: k1.shippingBin, qty: 2, doc: doc.id },
      { product: p1, from: b12, to: k1.shippingBin, qty: 2, doc: doc.id },
    ]);
    expect(await reservations(db, doc.id)).toEqual([]);
    const done = await db.query<{ qty_done: number }>('select qty_done from document_totals where document_id = $1', [doc.id]);
    expect(done.rows).toEqual([{ qty_done: 7 }]);

    // Повторне формування після відбору нічого не резервує: усе вже зібрано.
    expect((await release(db, manager, doc.id)).shortages).toEqual([]);
    expect(await reservations(db, doc.id)).toEqual([]);

    // Списання із зони відвантаження за документом не змінює поступ.
    await push([{ product: p1, from: k1.shippingBin, to: null, qty: 7, doc: doc.id }]);
    const bal = await db.query<{ qty: number }>('select qty from stock_balances where bin_id = $1 and product_id = $2', [k1.shippingBin, p1]);
    expect(bal.rows[0]?.qty ?? 0).toBe(0);
    expect((await db.query<{ qty_done: number }>('select qty_done from document_totals where document_id = $1', [doc.id])).rows).toEqual([{ qty_done: 7 }]);
  });

  test('завершення: списує відібране із зони відвантаження (лише своє, не більше залишку) і знімає резерв', async () => {
    const { db, k1, manager, push, stock } = await setup();
    const [p1, p2] = k1.products as [string, string];
    const [b11, b12] = k1.bins as [string, string];
    await stock(p1, b11, 10);
    await stock(p2, b12, 4);
    const doc = await save(db, manager, { warehouse_id: k1.warehouseId, type: 'shipment', lines: [{ product_id: p1, qty_expected: 8 }, { product_id: p2, qty_expected: 4 }] });
    await release(db, manager, doc.id);
    await push([
      { product: p1, from: b11, to: k1.shippingBin, qty: 6, doc: doc.id },
      { product: p2, from: b12, to: k1.shippingBin, qty: 4, doc: doc.id },
    ]);
    // Чужий товар у тій самій комірці відвантаження не чіпається.
    await push([{ product: p1, from: b11, to: k1.shippingBin, qty: 2 }]);

    const r = await rpc<{ written_off: Array<{ product_id: string; qty: number }> }>(db, manager, 'complete_shipment', { p_document_id: doc.id });
    expect(r.written_off.map((x) => [x.product_id, x.qty]).sort()).toEqual([[p1, 6], [p2, 4]].sort());
    const shp = await db.query<{ product_id: string; qty: number }>('select product_id, qty from stock_balances where bin_id = $1 and qty <> 0', [k1.shippingBin]);
    expect(shp.rows).toEqual([{ product_id: p1, qty: 2 }]);
    const st = await db.query<{ status: string }>('select status from documents where id = $1', [doc.id]);
    expect(st.rows[0]!.status).toBe('done');
    expect(await reservations(db, doc.id)).toEqual([]);
    expect((await db.query<{ n: number }>('select count(*)::int as n from stock_balance_mismatches()')).rows[0]!.n).toBe(0);
    expect(await failure(rpc(db, manager, 'complete_shipment', { p_document_id: doc.id }))).toMatch(/WM030/);
  });

  test('лист відбору — лише для відвантаження, лише відкритого, лише завідувачем', async () => {
    const { db, k1, manager, keeper } = await setup();
    const receipt = await save(db, manager, { warehouse_id: k1.warehouseId, lines: [] });
    expect(await failure(release(db, manager, receipt.id))).toMatch(/WM040/);
    const ship = await save(db, manager, { warehouse_id: k1.warehouseId, type: 'shipment', lines: [{ product_id: k1.products[0], qty_expected: 1 }] });
    expect(await failure(release(db, keeper, ship.id))).toMatch(/WM035/);
    expect(await failure(rpc(db, keeper, 'complete_shipment', { p_document_id: ship.id }))).toMatch(/WM035/);
    await db.query(`update documents set status = 'done' where id = $1`, [ship.id]);
    expect(await failure(release(db, manager, ship.id))).toMatch(/WM030/);
  });
});
