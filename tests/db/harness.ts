// Postgres у процесі (PGlite) з мінімальною заглушкою Supabase Auth.
// Дає змогу тестувати міграції, RLS і функції синхронізації без Docker.
import { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const ROOT = join(import.meta.dirname, '..', '..');

export const AUTH_STUB = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema auth;
grant usage on schema auth to anon, authenticated, service_role;
create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb not null default '{}'::jsonb);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'sub', '')::uuid
$$;
grant execute on function auth.uid() to anon, authenticated, service_role;
`;

export type Db = PGlite;

export async function createDb(): Promise<Db> {
  const db = new PGlite();
  await db.exec(AUTH_STUB);
  const dir = join(ROOT, 'supabase', 'migrations');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, file), 'utf8'));
  }
  return db;
}

/** Виконує fn від імені користувача так, як це робить PostgREST: роль authenticated + JWT claims. */
export async function asUser<T>(db: Db, userId: string, fn: (tx: Db) => Promise<T>): Promise<T> {
  await db.exec(`select set_config('request.jwt.claims', '${JSON.stringify({ sub: userId, role: 'authenticated' })}', false)`);
  await db.exec('set role authenticated');
  try {
    return await fn(db);
  } finally {
    await db.exec('reset role');
    await db.exec(`select set_config('request.jwt.claims', '', false)`);
  }
}

export async function rpc<T = any>(db: Db, userId: string, fn: string, args: Record<string, unknown>): Promise<T> {
  const names = Object.keys(args);
  const sql = `select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}) as result`;
  const values = names.map((n) => {
    const v = args[n];
    return v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
  });
  return asUser(db, userId, async (tx) => {
    const res = await tx.query<{ result: T }>(sql, values);
    return res.rows[0]!.result;
  });
}

export async function createUser(
  db: Db,
  opts: { name?: string; globalRole?: 'owner' | 'sales_manager'; warehouses?: Array<[string, 'storekeeper' | 'warehouse_manager']> } = {},
): Promise<string> {
  const id = randomUUID();
  // Профіль створює тригер на auth.users (як у Supabase); глобальну роль призначає власник окремо.
  await db.query('insert into auth.users (id, raw_user_meta_data) values ($1, $2)', [id, JSON.stringify({ full_name: opts.name ?? '' })]);
  if (opts.globalRole) {
    await db.query('update public.profiles set global_role = $2 where user_id = $1', [id, opts.globalRole]);
  }
  for (const [wh, role] of opts.warehouses ?? []) {
    await db.query('insert into public.user_warehouses (user_id, warehouse_id, role) values ($1, $2, $3)', [id, wh, role]);
  }
  return id;
}

export interface Fixture {
  warehouseId: string;
  receivingBin: string;
  shippingBin: string;
  transitBin: string;
  defectBin: string;
  storageZone: string;
  bins: string[];
  products: string[];
}

/** Склад зі службовими зонами, одним стелажем 2×3 і кількома товарами. */
export async function createWarehouse(db: Db, code: string, productIds?: string[]): Promise<Fixture> {
  const wh = (await db.query<{ id: string }>(`insert into warehouses (code, name) values ($1, $2) returning id`, [code, `Склад ${code}`]))
    .rows[0]!.id;
  const service = await db.query<{ code: string; id: string }>(
    `select b.code, b.id from bins b where b.warehouse_id = $1`,
    [wh],
  );
  const byCode = Object.fromEntries(service.rows.map((r) => [r.code, r.id]));
  const zone = (await db.query<{ id: string }>(
    `insert into zones (warehouse_id, code, name, type, width, height) values ($1, 'A', 'Зона A', 'storage', 10, 10) returning id`,
    [wh],
  )).rows[0]!.id;
  const rack = (await db.query<{ id: string }>(
    `insert into racks (warehouse_id, zone_id, code, levels_count, bins_per_level) values ($1, $2, 'A-01', 2, 3) returning id`,
    [wh, zone],
  )).rows[0]!.id;
  const bins: string[] = [];
  for (let level = 1; level <= 2; level++) {
    for (let pos = 1; pos <= 3; pos++) {
      const r = await db.query<{ id: string }>(
        `insert into bins (warehouse_id, zone_id, rack_id, level, position, code) values ($1, $2, $3, $4, $5, $6) returning id`,
        [wh, zone, rack, level, pos, `A-01-${level}-${pos}`],
      );
      bins.push(r.rows[0]!.id);
    }
  }
  let products = productIds;
  if (!products) {
    products = [];
    for (let i = 1; i <= 3; i++) {
      const r = await db.query<{ id: string }>(`insert into products (sku, name) values ($1, $2) returning id`, [
        `SKU-${code}-${i}`,
        `Товар ${i}`,
      ]);
      products.push(r.rows[0]!.id);
    }
  }
  return {
    warehouseId: wh,
    receivingBin: byCode['RCV']!,
    shippingBin: byCode['SHP']!,
    transitBin: byCode['TRN']!,
    defectBin: byCode['DEF']!,
    storageZone: zone,
    bins,
    products,
  };
}
