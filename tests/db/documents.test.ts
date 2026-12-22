import { describe, expect, test } from 'vitest';
import { uuidv7, type PushResponse } from '@wms/core';
import { asUser, createDb, createUser, createWarehouse, rpc, type Db } from './harness';

async function setup() {
  const db = await createDb();
  const k1 = await createWarehouse(db, 'K1');
  const k2 = await createWarehouse(db, 'K2', k1.products);
  const manager = await createUser(db, { name: 'Завідувач K1', warehouses: [[k1.warehouseId, 'warehouse_manager']] });
  const keeper = await createUser(db, { name: 'Комірник K1', warehouses: [[k1.warehouseId, 'storekeeper']] });
  const sales = await createUser(db, { name: 'Менеджер', globalRole: 'sales_manager' });
  return { db, k1, k2, manager, keeper, sales };
}

type Saved = { id: string; number: string; status: string };
const save = (db: Db, user: string, p: Record<string, unknown>) => rpc<Saved>(db, user, 'save_document', { p });

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (e) {
    const err = e as { message: string; code?: string };
    return `${err.code ?? ''} ${err.message}`;
  }
  return 'ok';
}

async function lines(db: Db, docId: string) {
  return (
    await db.query<{ id: string; product_id: string; qty_expected: number | null; line_no: number }>(
      'select id, product_id, qty_expected, line_no from document_lines where document_id = $1 order by line_no',
      [docId],
    )
  ).rows;
}

const year = String(new Date().getFullYear() % 100).padStart(2, '0');

describe('documents', () => {
  test('номери видає база за складом, типом і роком; ручний номер лишається', async () => {
    const { db, k1, k2, manager } = await setup();
    const a = await save(db, manager, { warehouse_id: k1.warehouseId, lines: [] });
    const b = await save(db, manager, { warehouse_id: k1.warehouseId, lines: [] });
    expect([a.number, b.number]).toEqual([`ПР-K1-${year}-00001`, `ПР-K1-${year}-00002`]);
    expect(a.status).toBe('open');

    const manual = await save(db, manager, { warehouse_id: k1.warehouseId, number: '  ТТН 4471 ', lines: [] });
    expect(manual.number).toBe('ТТН 4471');
    expect(await failure(save(db, manager, { warehouse_id: k1.warehouseId, number: 'ТТН 4471', lines: [] }))).toMatch(/WM033 document_number_taken/);

    // Номер, зайнятий вручну, генератор пропускає.
    await save(db, manager, { warehouse_id: k1.warehouseId, number: `ПР-K1-${year}-00003`, lines: [] });
    expect((await save(db, manager, { warehouse_id: k1.warehouseId, lines: [] })).number).toBe(`ПР-K1-${year}-00004`);

    // Інший склад — своя нумерація (власник створює документ на K2).
    const owner = await createUser(db, { name: 'Власник', globalRole: 'owner' });
    expect((await save(db, owner, { warehouse_id: k2.warehouseId, lines: [] })).number).toBe(`ПР-K2-${year}-00001`);
  });

  test('позиції: одна на товар, оновлення на місці зберігає id, прибрані видаляються', async () => {
    const { db, k1, manager } = await setup();
    const [p1, p2, p3] = k1.products;
    const doc = await save(db, manager, {
      warehouse_id: k1.warehouseId,
      note: 'Постачальник А',
      external_ref: 'INV-77',
      lines: [
        { product_id: p1, qty_expected: 120 },
        { product_id: p2, qty_expected: null },
      ],
    });
    const before = await lines(db, doc.id);
    expect(before.map((l) => [l.product_id, l.qty_expected, l.line_no])).toEqual([
      [p1, 120, 1],
      [p2, null, 2],
    ]);

    await save(db, manager, { id: doc.id, lines: [{ product_id: p3, qty_expected: 5 }, { product_id: p1, qty_expected: 100 }] });
    const after = await lines(db, doc.id);
    expect(after.map((l) => [l.product_id, l.qty_expected, l.line_no])).toEqual([
      [p3, 5, 1],
      [p1, 100, 2],
    ]);
    expect(after.find((l) => l.product_id === p1)!.id).toBe(before.find((l) => l.product_id === p1)!.id);
    const row = (await db.query<{ note: string; external_ref: string }>('select note, external_ref from documents where id = $1', [doc.id])).rows[0]!;
    expect(row).toEqual({ note: 'Постачальник А', external_ref: 'INV-77' });
  });

  test('перевірки позицій: дублікат, кількість, неактивний товар — і нічого не записано', async () => {
    const { db, k1, manager } = await setup();
    const [p1, p2] = k1.products;
    const count = async () => Number((await db.query<{ n: number }>('select count(*)::int as n from documents')).rows[0]!.n);
    const base = { warehouse_id: k1.warehouseId };
    expect(await failure(save(db, manager, { ...base, lines: [{ product_id: p1, qty_expected: 1 }, { product_id: p1, qty_expected: 2 }] }))).toMatch(/WM038/);
    expect(await failure(save(db, manager, { ...base, lines: [{ product_id: p1, qty_expected: -1 }] }))).toMatch(/WM037/);
    expect(await failure(save(db, manager, { ...base, lines: [{ product_id: p1, qty_expected: 1.5 }] }))).toMatch(/WM034/);
    expect(await failure(save(db, manager, { ...base, lines: [{ product_id: 'nope' }] }))).toMatch(/WM034/);
    await db.query('update products set is_active = false where id = $1', [p2]);
    expect(await failure(save(db, manager, { ...base, lines: [{ product_id: p2, qty_expected: 1 }] }))).toMatch(/WM039/);
    expect(await failure(save(db, manager, { ...base, type: 'transfer', lines: [] }))).toMatch(/WM034/);
    expect(await count()).toBe(0);
  });

  test('права: комірник і менеджер з продажу не створюють приймання; завідувач K1 — не на K2', async () => {
    const { db, k1, k2, manager, keeper, sales } = await setup();
    expect(await failure(save(db, keeper, { warehouse_id: k1.warehouseId, lines: [] }))).toMatch(/WM035/);
    expect(await failure(save(db, sales, { warehouse_id: k1.warehouseId, lines: [] }))).toMatch(/WM035/);
    expect(await failure(save(db, manager, { warehouse_id: k2.warehouseId, lines: [] }))).toMatch(/WM035/);
    const doc = await save(db, manager, { warehouse_id: k1.warehouseId, lines: [{ product_id: k1.products[0], qty_expected: 3 }] });
    // Комірник документ бачить, але змінити не може.
    expect(await failure(save(db, keeper, { id: doc.id, lines: [] }))).toMatch(/WM035/);
    const seen = await asUser(db, keeper, (tx) => tx.query('select id from document_lines where document_id = $1', [doc.id]));
    expect(seen.rows).toHaveLength(1);
  });

  test('закритий документ незмінний; тип і склад не змінюються ніколи', async () => {
    const { db, k1, k2, manager } = await setup();
    const doc = await save(db, manager, { warehouse_id: k1.warehouseId, lines: [{ product_id: k1.products[0], qty_expected: 3 }] });
    const upd = (sql: string) => asUser(db, manager, (tx) => tx.query(sql, [doc.id]));
    expect(await failure(upd(`update documents set type = 'shipment' where id = $1`))).toMatch(/permission denied/);
    // Тригер тримає правило і для ролей, які мають право на колонку.
    expect(await failure(db.query(`update documents set type = 'shipment' where id = $1`, [doc.id]))).toMatch(/WM031/);
    expect(await failure(asUser(db, manager, (tx) => tx.query('update documents set warehouse_id = $2 where id = $1', [doc.id, k2.warehouseId])))).toMatch(
      /permission denied/,
    );
    expect(await failure(upd(`update documents set number = '  ' where id = $1`))).toMatch(/WM034/);

    await upd(`update documents set status = 'done' where id = $1`);
    expect(await failure(upd(`update documents set status = 'open' where id = $1`))).toMatch(/WM030/);
    expect(await failure(upd(`update documents set note = 'x' where id = $1`))).toMatch(/WM030/);
    expect(await failure(save(db, manager, { id: doc.id, lines: [] }))).toMatch(/WM030/);
    expect(await failure(upd(`delete from document_lines where document_id = $1`))).toMatch(/WM030/);
    expect(await lines(db, doc.id)).toHaveLength(1);
  });

  test('поступ приймання — з журналу рухів, і рух після закриття документа теж приймається', async () => {
    const { db, k1, manager, keeper } = await setup();
    const [p1, p2] = k1.products as [string, string];
    const doc = await save(db, manager, { warehouse_id: k1.warehouseId, lines: [{ product_id: p1, qty_expected: 10 }] });
    let seq = 0;
    const phone = crypto.randomUUID();
    const receive = (product: string, qty: number) =>
      rpc<PushResponse>(db, keeper, 'push_batch', {
        p_batch: {
          device_id: phone,
          device_name: 'test',
          device_clock: new Date().toISOString(),
          bin_counts: [],
          movements: [
            {
              id: uuidv7(),
              product_id: product,
              from_bin_id: null,
              to_bin_id: k1.receivingBin,
              qty_base: qty,
              document_id: doc.id,
              reason: null,
              reverses_movement_id: null,
              user_id: keeper,
              device_seq: ++seq,
              created_at_device: new Date().toISOString(),
            },
          ],
        },
      });
    expect((await receive(p1, 6)).results[0]!.status).toBe('accepted');
    expect((await receive(p2, 2)).results[0]!.status).toBe('accepted');
    await asUser(db, manager, (tx) => tx.query(`update documents set status = 'done' where id = $1`, [doc.id]));
    expect((await receive(p1, 1)).results[0]!.status).toBe('accepted');
    const progress = await asUser(db, manager, (tx) =>
      tx.query<{ product_id: string; qty_expected: number | null; qty_done: number }>(
        'select product_id, qty_expected, qty_done from document_progress where document_id = $1 order by qty_done desc',
        [doc.id],
      ),
    );
    expect(progress.rows).toEqual([
      { product_id: p1, qty_expected: 10, qty_done: 7 },
      { product_id: p2, qty_expected: null, qty_done: 2 },
    ]);
  });
});

describe('синхронізація документів на телефон', () => {
  test('прибрана позиція приходить у pull_changes як видалення, у порядку курсора', async () => {
    const { db, k1, manager, keeper } = await setup();
    const [p1, p2] = k1.products as [string, string];
    const doc = await save(db, manager, { warehouse_id: k1.warehouseId, lines: [{ product_id: p1, qty_expected: 5 }, { product_id: p2, qty_expected: 3 }] });
    const pull = (since: number) => rpc<{ changes: Array<{ table: string; seq: number; row: any }>; cursor: number }>(db, keeper, 'pull_changes', { p_warehouse_id: k1.warehouseId, p_since: since });
    const first = await pull(0);
    const line1 = first.changes.find((c) => c.table === 'document_lines' && c.row.product_id === p1)!.row.id;
    expect(first.changes.filter((c) => c.table === 'document_lines')).toHaveLength(2);

    await save(db, manager, { id: doc.id, lines: [{ product_id: p2, qty_expected: 3 }] });
    const next = await pull(first.cursor);
    // p2 стала першою позицією (line_no 2 → 1), тому надіслана знову; p1 — надгробком.
    expect(next.changes.map((c) => c.table).sort()).toEqual(['deleted', 'document_lines', 'documents']);
    expect(next.changes.find((c) => c.table === 'deleted')!.row).toEqual({ table: 'document_lines', id: line1 });
    expect(next.changes.find((c) => c.table === 'document_lines')!.row).toMatchObject({ product_id: p2, line_no: 1 });
    // Збереження без змін позицій не надсилає їх повторно.
    await save(db, manager, { id: doc.id, lines: [{ product_id: p2, qty_expected: 3 }] });
    expect((await pull(next.cursor)).changes.map((c) => c.table)).toEqual(['documents']);

    // Чужий склад видалень не бачить.
    const k3 = await createWarehouse(db, 'K3', k1.products);
    const other = await createUser(db, { name: 'Комірник K3', warehouses: [[k3.warehouseId, 'storekeeper']] });
    const foreign = await rpc<{ changes: Array<{ table: string }> }>(db, other, 'pull_changes', { p_warehouse_id: k3.warehouseId, p_since: first.cursor });
    expect(foreign.changes.some((c) => c.table === 'deleted')).toBe(false);
  });
});

describe('document_totals', () => {
  test('кожен рух за документом оновлює виконання, і воно йде телефонам у pull_changes', async () => {
    const { db, k1, manager, keeper } = await setup();
    const [p1] = k1.products as [string];
    const doc = await save(db, manager, { warehouse_id: k1.warehouseId, lines: [{ product_id: p1, qty_expected: 10 }] });
    const phone = crypto.randomUUID();
    let seq = 0;
    const mv = (qty: number, extra: Record<string, unknown> = {}) => ({
      id: uuidv7(), product_id: p1, from_bin_id: null, to_bin_id: k1.receivingBin, qty_base: qty, document_id: doc.id, reason: null,
      reverses_movement_id: null, user_id: keeper, device_seq: ++seq, created_at_device: new Date().toISOString(), ...extra,
    });
    const push = (movements: unknown[]) =>
      rpc<PushResponse>(db, keeper, 'push_batch', { p_batch: { device_id: phone, device_name: 't', device_clock: new Date().toISOString(), bin_counts: [], movements } });
    await push([mv(4), mv(3)]);
    const total = async () => (await db.query<{ qty_done: number }>('select qty_done from document_totals where document_id = $1', [doc.id])).rows[0]?.qty_done;
    expect(await total()).toBe(7);
    // Розміщення з RCV на полицю за тим самим документом приймання — не приймання: виконання не змінюється
    // і нового рядка для телефонів не з'являється.
    const seqBefore = (await db.query<{ s: string }>('select sync_seq::text as s from document_totals where document_id = $1', [doc.id])).rows[0]!.s;
    const put = await push([mv(5, { id: uuidv7(), from_bin_id: k1.receivingBin, to_bin_id: k1.bins[0] })]);
    expect(put.results[0]).toMatchObject({ status: 'accepted' });
    expect(await total()).toBe(7);
    expect((await db.query<{ s: string }>('select sync_seq::text as s from document_totals where document_id = $1', [doc.id])).rows[0]!.s).toBe(seqBefore);
    const pulled = await rpc<{ changes: Array<{ table: string; row: any }> }>(db, keeper, 'pull_changes', { p_warehouse_id: k1.warehouseId, p_since: 0 });
    expect(pulled.changes.filter((c) => c.table === 'document_totals').map((c) => c.row.qty_done)).toEqual([7]);
  });
});
