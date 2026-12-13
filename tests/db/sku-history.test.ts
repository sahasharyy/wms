import { describe, expect, test } from 'vitest';
import { asUser, createDb, createUser, createWarehouse, rpc } from './harness';

async function setup() {
  const db = await createDb();
  const k1 = await createWarehouse(db, 'K1');
  const manager = await createUser(db, { warehouses: [[k1.warehouseId, 'warehouse_manager']] });
  const one = async (sql: string, args: unknown[] = []) => (await asUser(db, manager, (tx) => tx.query<Record<string, unknown>>(sql, args))).rows[0];
  return { db, manager, one };
}

describe('зміна артикула з історією', () => {
  test('перейменування зберігає старий артикул; назад — прибирає; чужий артикул не взяти', async () => {
    const { one } = await setup();
    const p = (await one(`insert into products (sku, name) values ('OLD-1', 'Фарба') returning id, label`))!;
    await one(`insert into products (sku, name) values ('OTHER', 'Лак')`);

    expect(await one(`update products set sku = ' NEW-1 ' where id = $1 returning sku, old_skus, label`, [p.id])).toEqual({ sku: 'NEW-1', old_skus: ['OLD-1'], label: p.label });
    expect(await one(`update products set sku = 'NEW-2' where id = $1 returning old_skus`, [p.id])).toEqual({ old_skus: ['OLD-1', 'NEW-1'] });
    // Повернення до старого (регістр не важить) — його більше немає серед попередніх.
    expect(await one(`update products set sku = 'old-1' where id = $1 returning old_skus`, [p.id])).toEqual({ old_skus: ['NEW-1', 'NEW-2'] });
    // Ручний список: порожні, повтори й поточний відкидаються.
    expect(await one(`update products set old_skus = array['NEW-1', 'new-1 ', '', 'OLD-1', 'X-9'] where id = $1 returning old_skus`, [p.id])).toEqual({ old_skus: ['NEW-1', 'X-9'] });

    // Чужий: поточний артикул іншого товару як попередній, і попередній іншого товару як новий.
    await expect(one(`update products set old_skus = array['other'] where id = $1`, [p.id])).rejects.toThrow(/sku_taken/);
    await expect(one(`insert into products (sku, name) values ('x-9', 'Дубль')`)).rejects.toThrow(/sku_taken/);
    await expect(one(`update products set sku = 'NEW-1' where sku = 'OTHER'`)).rejects.toThrow(/sku_taken/);
  });

  test('імпорт: «Старий артикул» перейменовує, файл зі старим артикулом оновлює той самий товар', async () => {
    const { db, manager, one } = await setup();
    await rpc(db, manager, 'import_products', { p_rows: [{ row: 2, sku: 'A-1', name: 'Болт' }, { row: 3, sku: 'B-1', name: 'Гайка' }], p_dry_run: false });
    const label = (await one(`select label from products where sku = 'A-1'`))!.label;

    const renamed = await rpc(db, manager, 'import_products', { p_rows: [{ row: 2, sku: 'A-2', old_sku: 'A-1', name: 'Болт' }], p_dry_run: false });
    expect(renamed.summary).toMatchObject({ created: 0, updated: 1 });
    expect(renamed.rows[0].changes).toEqual(['артикул A-1 → A-2']);
    expect(await one(`select sku, old_skus, label from products where label = $1`, [label])).toEqual({ sku: 'A-2', old_skus: ['A-1'], label });

    // Старий прайс зі старим артикулом: той самий товар, артикул лишається новим, назва оновлюється.
    const old = await rpc(db, manager, 'import_products', { p_rows: [{ row: 2, sku: 'a-1', name: 'Болт М8' }], p_dry_run: false });
    expect(old.summary).toMatchObject({ created: 0, updated: 1 });
    expect(old.rows[0].changes).toEqual(['знайдено за старим артикулом, тепер A-2', 'назва']);
    expect(await one(`select sku, name from products where label = $1`, [label])).toEqual({ sku: 'A-2', name: 'Болт М8' });
    const same = await rpc(db, manager, 'import_products', { p_rows: [{ row: 2, sku: 'A-1', name: 'Болт М8' }], p_dry_run: true });
    expect(same.summary).toMatchObject({ unchanged: 1, updated: 0 });

    // Перейменування в чужий попередній артикул — помилка рядка, нічого не записано.
    const clash = await rpc(db, manager, 'import_products', { p_rows: [{ row: 2, sku: 'A-1', old_sku: 'B-1', name: 'Гайка' }], p_dry_run: true });
    expect(clash.rows[0]).toMatchObject({ status: 'error' });
    expect(clash.rows[0].errors[0]).toMatch(/попередній артикул іншого товару/);
    expect(await one(`select string_agg(sku, ',' order by sku) as skus from products where sku not like 'SKU-%'`)).toEqual({ skus: 'A-2,B-1' });
  });

  test('новий товар без типу зберігання; наклейки — лише після вибору; «Старий артикул» нового товару зберігається', async () => {
    const { db, manager, one } = await setup();
    const res = await rpc(db, manager, 'import_products', { p_rows: [{ row: 2, sku: '18300', old_sku: '19900', name: 'Бойлер' }], p_dry_run: false });
    expect(res.summary).toMatchObject({ created: 1 });
    const p = (await one(`select id, storage_type, old_skus from products where sku = '18300'`))!;
    expect(p).toMatchObject({ storage_type: null, old_skus: ['19900'] });
    await expect(rpc(db, manager, 'create_unit_labels', { p_product_id: p.id, p_count: 1 })).rejects.toThrow(/storage_type_unset/);
    await one(`update products set storage_type = 'piece' where id = $1`, [p.id]);
    expect((await rpc<{ kind: string }>(db, manager, 'create_unit_labels', { p_product_id: p.id, p_count: 1 })).kind).toBe('piece');
  });
});
