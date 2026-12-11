import { describe, expect, test } from 'vitest';
import { asUser, createDb, createUser, createWarehouse, rpc } from './harness';

async function setup() {
  const db = await createDb();
  const k1 = await createWarehouse(db, 'K1');
  const manager = await createUser(db, { name: 'Завідувач', warehouses: [[k1.warehouseId, 'warehouse_manager']] });
  const keeper = await createUser(db, { name: 'Комірник', warehouses: [[k1.warehouseId, 'storekeeper']] });
  const sales = await createUser(db, { name: 'Продажі', globalRole: 'sales_manager' });
  return { db, k1, manager, keeper, sales };
}

const rows = [
  { row: 2, sku: 'BLT-1', name: 'Болт', packs: [{ name: 'Коробка', factor: 100 }] },
  { row: 3, sku: 'NUT-1', name: 'Гайка', base_unit: 'шт', external_id: 'bas-17' },
];

describe('import_products', () => {
  test('dry run reports changes and writes nothing; real run writes the same', async () => {
    const { db, manager } = await setup();
    const before = (await db.query<{ n: number }>('select count(*)::int as n from products')).rows[0]!.n;
    const preview = await rpc(db, manager, 'import_products', { p_rows: rows, p_dry_run: true });
    expect(preview.applied).toBe(false);
    expect(preview.summary).toMatchObject({ created: 2, errors: 0, packs_created: 1 });
    expect((await db.query<{ n: number }>('select count(*)::int as n from products')).rows[0]!.n).toBe(before);

    const done = await rpc(db, manager, 'import_products', { p_rows: rows, p_dry_run: false });
    expect(done.applied).toBe(true);
    expect(done.summary).toEqual(preview.summary);
    const pack = await db.query<{ factor: number }>(
      `select u.factor from pack_units u join products p on p.id = u.product_id where p.sku = 'BLT-1'`,
    );
    expect(pack.rows).toEqual([{ factor: 100 }]);

    // Повторний імпорт того самого файла нічого не змінює.
    const again = await rpc(db, manager, 'import_products', { p_rows: rows, p_dry_run: false });
    expect(again.summary).toMatchObject({ created: 0, updated: 0, unchanged: 2, packs_created: 0 });
  });

  test('existing product keeps its label; a new pack factor replaces the pack with a new label', async () => {
    const { db, manager } = await setup();
    await rpc(db, manager, 'import_products', { p_rows: rows, p_dry_run: false });
    const label = async (sql: string) => (await db.query<{ label: string }>(sql)).rows.map((r) => r.label);
    const productLabel = await label(`select label from products where sku = 'BLT-1'`);
    const oldPack = await label(`select u.label from pack_units u join products p on p.id = u.product_id where p.sku = 'BLT-1'`);

    const res = await rpc(db, manager, 'import_products', {
      p_rows: [{ row: 2, sku: 'BLT-1', name: 'Болт М8', packs: [{ name: 'коробка', factor: 50 }] }],
      p_dry_run: false,
    });
    expect(res.rows[0]).toMatchObject({
      status: 'updated',
      changes: ['назва'],
      packs: [{ name: 'коробка', factor: 50, status: 'replaced', old_factor: 100 }],
    });
    expect(await label(`select label from products where sku = 'BLT-1'`)).toEqual(productLabel);
    const packs = await db.query<{ label: string; factor: number; is_active: boolean }>(
      `select u.label, u.factor, u.is_active from pack_units u join products p on p.id = u.product_id
        where p.sku = 'BLT-1' order by u.is_active`,
    );
    expect(packs.rows).toEqual([
      { label: oldPack[0], factor: 100, is_active: false },
      { label: expect.not.stringMatching(oldPack[0]!), factor: 50, is_active: true },
    ]);
  });

  test('any error means nothing is written, and the report says which rows', async () => {
    const { db, manager } = await setup();
    await db.query(`insert into products (sku, name, external_id) values ('OTHER', 'Інший', 'bas-1')`);
    const bad = [
      { row: 2, sku: 'OK-1', name: 'Нормальний' },
      { row: 3, sku: '', name: 'Без артикула' },
      { row: 4, sku: 'ok-1', name: 'Дубль у файлі' },
      { row: 5, sku: 'EXT', name: 'Чужий код', external_id: 'bas-1' },
      { row: 6, sku: 'PK', name: 'Погана упаковка', packs: [{ name: 'Ящик', factor: 0 }] },
    ];
    const preview = await rpc(db, manager, 'import_products', { p_rows: bad, p_dry_run: true });
    expect(preview.summary).toMatchObject({ created: 1, errors: 4 });
    expect(preview.rows.map((r: any) => [r.row, r.status])).toEqual([
      [2, 'created'], [3, 'error'], [4, 'error'], [5, 'error'], [6, 'error'],
    ]);
    expect(preview.rows[2].errors[0]).toContain('повторюється');
    expect(preview.rows[3].errors[0]).toContain('іншому товару');

    await expect(rpc(db, manager, 'import_products', { p_rows: bad, p_dry_run: false })).rejects.toThrow(/import_has_errors/);
    expect((await db.query(`select 1 from products where sku = 'OK-1'`)).rows).toHaveLength(0);
  });

  test('base unit cannot change once the product has movements', async () => {
    const { db, k1, manager } = await setup();
    const sku = (await db.query<{ sku: string }>('select sku from products where id = $1', [k1.products[0]])).rows[0]!.sku;
    await rpc(db, manager, 'push_batch', {
      p_batch: {
        device_id: crypto.randomUUID(), device_name: 't', device_clock: new Date().toISOString(), bin_counts: [],
        movements: [{
          id: '01900000-0000-7000-8000-000000000001', product_id: k1.products[0], from_bin_id: null, to_bin_id: k1.receivingBin,
          qty_base: 5, document_id: null, reason: null, reverses_movement_id: null, user_id: manager, device_seq: 1,
          created_at_device: new Date().toISOString(),
        }],
      },
    });
    const res = await rpc(db, manager, 'import_products', { p_rows: [{ row: 2, sku, name: 'Товар 1', base_unit: 'кг' }] });
    expect(res.rows[0].status).toBe('error');
    expect(res.rows[0].errors[0]).toContain('уже є рухи');
  });

  test('storekeepers and sales managers cannot import', async () => {
    const { db, keeper, sales } = await setup();
    for (const user of [keeper, sales]) {
      await expect(rpc(db, user, 'import_products', { p_rows: rows })).rejects.toThrow(/import_forbidden/);
    }
    await expect(asUser(db, keeper, (tx) => tx.query(`insert into products (sku, name) values ('X', 'X')`))).rejects.toThrow();
  });
});
