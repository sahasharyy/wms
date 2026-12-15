import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { createDb } from './harness';

const SEED = readFileSync(join(import.meta.dirname, '..', '..', 'supabase', 'seed.sql'), 'utf8');

test('seed applies on top of migrations, is idempotent and gives a usable warehouse', async () => {
  const db = await createDb();
  await db.exec(SEED);
  await db.exec(SEED);

  const wh = await db.query<{ n: number }>(`select count(*)::int as n from warehouses where code = 'K1'`);
  expect(wh.rows[0]!.n).toBe(1);

  const bins = await db.query<{ type: string; n: number }>(
    `select z.type::text as type, count(*)::int as n from bins b join zones z on z.id = b.zone_id
     join warehouses w on w.id = b.warehouse_id where w.code = 'K1' group by z.type order by z.type`,
  );
  expect(Object.fromEntries(bins.rows.map((r) => [r.type, r.n]))).toEqual({
    storage: 3 * 4 + 3 * 4 + 2 * 3,
    receiving: 1,
    shipping: 1,
    defect: 1,
    transit: 1,
  });

  const products = await db.query<{ n: number }>('select count(*)::int as n from products');
  expect(products.rows[0]!.n).toBe(8);
  const packs = await db.query<{ n: number }>('select count(*)::int as n from pack_units');
  expect(packs.rows[0]!.n).toBe(6);
});
