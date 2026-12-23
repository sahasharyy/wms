import { describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { uuidv7, type MovementRecord, type PushResponse, type PullResponse } from '@wms/core';
import { asUser, createDb, createUser, createWarehouse, rpc, type Db, type Fixture } from './harness';

let seqByDevice = new Map<string, number>();

function mv(user: string, device: string, m: Partial<MovementRecord> & Pick<MovementRecord, 'product_id'>, at = new Date()): MovementRecord {
  const seq = (seqByDevice.get(device) ?? 0) + 1;
  seqByDevice.set(device, seq);
  return {
    id: uuidv7(at.getTime()),
    from_bin_id: null,
    to_bin_id: null,
    qty_base: 1,
    document_id: null,
    reason: null,
    reverses_movement_id: null,
    user_id: user,
    device_seq: seq,
    created_at_device: at.toISOString(),
    ...m,
  };
}

function push(db: Db, user: string, device: string, movements: MovementRecord[], bin_counts: unknown[] = [], clock = new Date()) {
  return rpc<PushResponse>(db, user, 'push_batch', {
    p_batch: { device_id: device, device_name: 'test', device_clock: clock.toISOString(), movements, bin_counts },
  });
}

async function balance(db: Db, product: string, bin: string): Promise<number | undefined> {
  const r = await db.query<{ qty: number }>('select qty from stock_balances where product_id = $1 and bin_id = $2', [product, bin]);
  return r.rows[0]?.qty;
}

async function setup() {
  seqByDevice = new Map();
  const db = await createDb();
  const k1 = await createWarehouse(db, 'K1');
  const k2 = await createWarehouse(db, 'K2', k1.products);
  const keeper = await createUser(db, { name: 'Комірник K1', warehouses: [[k1.warehouseId, 'storekeeper']] });
  const keeper2 = await createUser(db, { name: 'Комірник K2', warehouses: [[k2.warehouseId, 'storekeeper']] });
  const manager = await createUser(db, { name: 'Завідувач K1', warehouses: [[k1.warehouseId, 'warehouse_manager']] });
  const owner = await createUser(db, { name: 'Власник', globalRole: 'owner' });
  return { db, k1, k2, keeper, keeper2, manager, owner };
}

/** Прийняти товар у зону приймання і розмістити в комірку. */
async function stock(db: Db, user: string, device: string, f: Fixture, product: string, bin: string, qty: number) {
  const res = await push(db, user, device, [
    mv(user, device, { product_id: product, to_bin_id: f.receivingBin, qty_base: qty }),
    mv(user, device, { product_id: product, from_bin_id: f.receivingBin, to_bin_id: bin, qty_base: qty }),
  ]);
  expect(res.results.map((r) => r.status)).toEqual(['accepted', 'accepted']);
}

describe('schema basics', () => {
  test('service_role (secret key) has explicit grants: reads and edits reference data', async () => {
    const db = await createDb();
    const f = await createWarehouse(db, 'S1');
    await db.exec('set role service_role');
    try {
      const wh = await db.query<{ code: string }>('select code from warehouses where id = $1', [f.warehouseId]);
      expect(wh.rows).toEqual([{ code: 'S1' }]);
      await db.query('update products set name = $2 where id = $1', [f.products[0], 'Нова назва']);
      const p = await db.query<{ name: string }>('select name from products where id = $1', [f.products[0]]);
      expect(p.rows).toEqual([{ name: 'Нова назва' }]);
    } finally {
      await db.exec('reset role');
    }
  });

  test('profile is created from auth.users with full_name from metadata', async () => {
    const db = await createDb();
    const id = randomUUID();
    await db.query('insert into auth.users (id, raw_user_meta_data) values ($1, $2)', [id, JSON.stringify({ full_name: ' Іван Петренко ' })]);
    const p = await db.query<{ full_name: string; global_role: string | null; is_active: boolean }>(
      'select full_name, global_role, is_active from profiles where user_id = $1',
      [id],
    );
    expect(p.rows).toEqual([{ full_name: 'Іван Петренко', global_role: null, is_active: true }]);
    const bare = randomUUID();
    await db.query('insert into auth.users (id) values ($1)', [bare]);
    expect((await db.query('select full_name from profiles where user_id = $1', [bare])).rows).toEqual([{ full_name: '' }]);
  });

  test('warehouse gets service zones with default bins and valid labels', async () => {
    const { db, k1 } = await setup();
    const r = await db.query<{ code: string; type: string; label: string; rack_id: string | null }>(
      `select z.code, z.type, b.label, b.rack_id from bins b join zones z on z.id = b.zone_id
       where b.warehouse_id = $1 and b.rack_id is null order by z.code`,
      [k1.warehouseId],
    );
    expect(r.rows.map((x) => [x.code, x.type])).toEqual([
      ['DEF', 'defect'],
      ['RCV', 'receiving'],
      ['SHP', 'shipping'],
      ['TRN', 'transit'],
    ]);
    for (const row of r.rows) expect(row.label).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
  });

  test('bin codes may repeat across warehouses, labels never do', async () => {
    const { db } = await setup();
    const r = await db.query<{ n: number; labels: number }>(
      `select count(*)::int as n, count(distinct label)::int as labels from bins where code = 'A-01-1-1'`,
    );
    expect(r.rows[0]).toEqual({ n: 2, labels: 2 });
  });

  test('pack factor and labels are immutable', async () => {
    const { db, k1 } = await setup();
    const pu = (await db.query<{ id: string }>(
      `insert into pack_units (product_id, name, factor) values ($1, 'Коробка', 12) returning id`,
      [k1.products[0]],
    )).rows[0]!.id;
    await expect(db.query('update pack_units set factor = 10 where id = $1', [pu])).rejects.toThrow('pack_unit_factor_immutable');
    await expect(db.query(`update bins set label = 'ZZZZZZZZ' where id = $1`, [k1.bins[0]])).rejects.toThrow('label_immutable');
    await db.query('update pack_units set is_active = false where id = $1', [pu]);
  });
});

describe('push_batch', () => {
  test('accepts, updates balances, and is idempotent on retry', async () => {
    const { db, k1, keeper } = await setup();
    const dev = randomUUID();
    const [p] = k1.products as [string];
    const batch = [
      mv(keeper, dev, { product_id: p, to_bin_id: k1.receivingBin, qty_base: 24 }),
      mv(keeper, dev, { product_id: p, from_bin_id: k1.receivingBin, to_bin_id: k1.bins[0], qty_base: 20 }),
    ];
    const first = await push(db, keeper, dev, batch);
    expect(first.results.map((r) => r.status)).toEqual(['accepted', 'accepted']);
    const second = await push(db, keeper, dev, batch);
    expect(second.results.map((r) => r.status)).toEqual(['duplicate', 'duplicate']);
    expect(second.results.map((r: any) => r.server_seq)).toEqual(first.results.map((r: any) => r.server_seq));

    expect(await balance(db, p, k1.receivingBin)).toBe(4);
    expect(await balance(db, p, k1.bins[0]!)).toBe(20);
    expect((await db.query('select count(*)::int as n from movements')).rows[0]).toEqual({ n: 2 });
    expect((await db.query('select * from stock_balance_mismatches()')).rows).toEqual([]);
  });

  test('same id with different content is rejected, nothing is lost', async () => {
    const { db, k1, keeper } = await setup();
    const dev = randomUUID();
    const m = mv(keeper, dev, { product_id: k1.products[0]!, to_bin_id: k1.receivingBin, qty_base: 5 });
    await push(db, keeper, dev, [m]);
    const res = await push(db, keeper, dev, [{ ...m, qty_base: 50 }]);
    expect(res.results[0]).toMatchObject({ status: 'rejected', error: 'id_conflict' });
    const rej = await db.query<{ error: string; payload: any }>('select error, payload from rejected_records');
    expect(rej.rows[0]!.error).toBe('id_conflict');
    expect(rej.rows[0]!.payload.qty_base).toBe(50);
  });

  test('movements are append-only', async () => {
    const { db, k1, keeper } = await setup();
    const dev = randomUUID();
    await stock(db, keeper, dev, k1, k1.products[0]!, k1.bins[0]!, 3);
    await expect(db.query('update movements set qty_base = 100')).rejects.toThrow('append-only');
    await expect(db.query('delete from movements')).rejects.toThrow('append-only');
  });

  test('negative balance is accepted and opens a single discrepancy', async () => {
    const { db, k1, keeper } = await setup();
    const dev = randomUUID();
    const [p] = k1.products as [string];
    await stock(db, keeper, dev, k1, p, k1.bins[0]!, 2);
    const res = await push(db, keeper, dev, [
      mv(keeper, dev, { product_id: p, from_bin_id: k1.bins[0]!, to_bin_id: k1.shippingBin, qty_base: 3 }),
      mv(keeper, dev, { product_id: p, from_bin_id: k1.bins[0]!, to_bin_id: k1.shippingBin, qty_base: 1 }),
    ]);
    expect(res.results.map((r) => r.status)).toEqual(['accepted', 'accepted']);
    expect(await balance(db, p, k1.bins[0]!)).toBe(-2);
    const d = await db.query<{ expected: number; cause: string; status: string }>(
      'select expected, cause, status from discrepancies',
    );
    expect(d.rows).toEqual([{ expected: -2, cause: 'negative_balance', status: 'open' }]);
  });

  test('server-side rules: access, receipt zone, write-off zone, cross-warehouse', async () => {
    const { db, k1, k2, keeper, manager } = await setup();
    const dev = randomUUID();
    const [p] = k1.products as [string];
    await stock(db, keeper, dev, k1, p, k1.bins[0]!, 10);

    const res = await push(db, keeper, dev, [
      mv(keeper, dev, { product_id: p, to_bin_id: k2.receivingBin, qty_base: 1 }),
      mv(keeper, dev, { product_id: p, to_bin_id: k1.bins[1]!, qty_base: 1 }),
      mv(keeper, dev, { product_id: p, from_bin_id: k1.bins[0]!, qty_base: 1 }),
      mv(keeper, dev, { product_id: p, from_bin_id: k1.bins[0]!, to_bin_id: k2.transitBin, qty_base: 1 }),
      mv(keeper, dev, { product_id: p, from_bin_id: k1.bins[0]!, to_bin_id: randomUUID(), qty_base: 1 }),
      mv(keeper, dev, { product_id: p, from_bin_id: k1.bins[0]!, to_bin_id: k1.bins[1]!, qty_base: 0 }),
      { ...mv(keeper, dev, { product_id: p, to_bin_id: k1.receivingBin }), created_at_device: null as any },
    ]);
    expect(res.results.map((r: any) => r.error ?? r.status)).toEqual([
      'no_access',
      'external_receipt_not_in_receiving',
      'writeoff_not_from_shipping',
      'cross_warehouse_requires_transfer',
      'bin_not_found',
      'qty_invalid',
      expect.stringContaining('invalid_data'),
    ]);

    // Коригування від завідувача може оприбуткувати прямо в комірку.
    const adj = (await db.query<{ id: string }>(
      `insert into documents (type, warehouse_id) values ('adjustment', $1) returning id`,
      [k1.warehouseId],
    )).rows[0]!.id;
    const mdev = randomUUID();
    const ok = await push(db, manager, mdev, [
      mv(manager, mdev, { product_id: p, to_bin_id: k1.bins[1]!, qty_base: 2, document_id: adj, reason: 'знайдено' }),
    ]);
    expect(ok.results[0]!.status).toBe('accepted');
    // А комірнику — ні, навіть із документом коригування.
    const no = await push(db, keeper, dev, [mv(keeper, dev, { product_id: p, to_bin_id: k1.bins[1]!, document_id: adj })]);
    expect(no.results[0]).toMatchObject({ status: 'rejected', error: 'external_receipt_not_in_receiving' });
  });

  test('inter-warehouse transfer goes through destination transit', async () => {
    const { db, k1, k2, keeper, keeper2 } = await setup();
    const [p] = k1.products as [string];
    const d1 = randomUUID();
    const d2 = randomUUID();
    await stock(db, keeper, d1, k1, p, k1.shippingBin, 5);
    const doc = (await db.query<{ id: string }>(
      `insert into documents (type, warehouse_id, counterpart_warehouse_id) values ('inter_transfer', $1, $2) returning id`,
      [k1.warehouseId, k2.warehouseId],
    )).rows[0]!.id;

    const out = await push(db, keeper, d1, [
      mv(keeper, d1, { product_id: p, from_bin_id: k1.shippingBin, to_bin_id: k2.transitBin, qty_base: 5, document_id: doc }),
    ]);
    expect(out.results[0]!.status).toBe('accepted');
    const inc = await push(db, keeper2, d2, [
      mv(keeper2, d2, { product_id: p, from_bin_id: k2.transitBin, to_bin_id: k2.receivingBin, qty_base: 5, document_id: doc }),
    ]);
    expect(inc.results[0]!.status).toBe('accepted');
    expect(await balance(db, p, k2.receivingBin)).toBe(5);
    expect(await balance(db, p, k2.transitBin)).toBe(0);
    const prog = await db.query('select qty_done from document_progress where document_id = $1', [doc]);
    expect(prog.rows).toEqual([{ qty_done: 5 }]);
  });

  test('records clock skew of the device', async () => {
    const { db, k1, keeper } = await setup();
    const dev = randomUUID();
    await push(db, keeper, dev, [], [], new Date(Date.now() + 10 * 60_000));
    const r = await db.query<{ last_clock_skew_ms: number }>('select last_clock_skew_ms from devices where id = $1', [dev]);
    expect(r.rows[0]!.last_clock_skew_ms).toBeGreaterThan(9 * 60_000);
    void k1;
  });

  test('only users who logged in on the device can be authors', async () => {
    const { db, k1, keeper, manager } = await setup();
    const dev = randomUUID();
    const m = mv(manager, dev, { product_id: k1.products[0]!, to_bin_id: k1.receivingBin });
    const res = await push(db, keeper, dev, [m]);
    expect(res.results[0]).toMatchObject({ status: 'rejected', error: 'user_not_on_device' });
    await push(db, manager, dev, []); // завідувач увійшов на цьому телефоні
    const res2 = await push(db, keeper, dev, [{ ...m, device_seq: m.device_seq + 100 }]);
    expect(res2.results[0]!.status).toBe('accepted');
    const row = await db.query<{ user_id: string; pushed_by: string }>('select user_id, pushed_by from movements');
    expect(row.rows[0]).toEqual({ user_id: manager, pushed_by: keeper });
  });
});

describe('pull_changes', () => {
  test('pages in order, never skips, scoped to the warehouse', async () => {
    const { db, k1, k2, keeper, keeper2 } = await setup();
    const dev = randomUUID();
    await stock(db, keeper, dev, k1, k1.products[0]!, k1.bins[0]!, 7);
    await stock(db, keeper2, randomUUID(), k2, k1.products[1]!, k2.bins[0]!, 9);

    const seen: any[] = [];
    let cursor = 0;
    for (let page = 0; page < 100; page++) {
      const res = await rpc<PullResponse>(db, keeper, 'pull_changes', { p_warehouse_id: k1.warehouseId, p_since: cursor, p_limit: 5 });
      for (const c of res.changes) expect(c.seq).toBeGreaterThan(cursor);
      seen.push(...res.changes);
      cursor = res.cursor;
      if (!res.has_more) break;
    }
    const tables = new Set(seen.map((c) => c.table));
    expect(tables).toEqual(new Set(['warehouses', 'zones', 'racks', 'bins', 'products', 'stock_balances']));
    const balances = seen.filter((c) => c.table === 'stock_balances').map((c) => c.row);
    expect(balances.every((b) => b.warehouse_id === k1.warehouseId)).toBe(true);
    // Комірки іншого складу — лише «В дорозі».
    const foreignBins = seen.filter((c) => c.table === 'bins' && c.row.warehouse_id === k2.warehouseId);
    expect(foreignBins.map((c) => c.row.code)).toEqual(['TRN']);

    const again = await rpc<PullResponse>(db, keeper, 'pull_changes', { p_warehouse_id: k1.warehouseId, p_since: cursor });
    expect(again.changes).toEqual([]);
    expect(again.cursor).toBe(cursor);
  });

  test('refuses a warehouse without access', async () => {
    const { db, k2, keeper } = await setup();
    await expect(rpc(db, keeper, 'pull_changes', { p_warehouse_id: k2.warehouseId, p_since: 0 })).rejects.toThrow('no_access');
  });
});

describe('row level security', () => {
  test('storekeeper sees only own warehouse stock and cannot write the journal directly', async () => {
    const { db, k1, k2, keeper, keeper2, owner } = await setup();
    await stock(db, keeper, randomUUID(), k1, k1.products[0]!, k1.bins[0]!, 1);
    await stock(db, keeper2, randomUUID(), k2, k1.products[0]!, k2.bins[0]!, 1);

    const visible = (user: string) =>
      asUser(db, user, async (tx) => (await tx.query<{ warehouse_id: string }>('select warehouse_id from stock_balances where qty <> 0')).rows);
    expect(new Set((await visible(keeper)).map((r) => r.warehouse_id))).toEqual(new Set([k1.warehouseId]));
    expect(new Set((await visible(owner)).map((r) => r.warehouse_id))).toEqual(new Set([k1.warehouseId, k2.warehouseId]));

    await expect(
      asUser(db, keeper, (tx) =>
        tx.query(
          `insert into movements (id, product_id, to_bin_id, qty_base, user_id, pushed_by, device_id, device_seq, created_at_device, server_seq)
           values (gen_random_uuid(), $1, $2, 1, $3, $3, gen_random_uuid(), 1, now(), 1)`,
          [k1.products[0], k1.receivingBin, keeper],
        ),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(asUser(db, keeper, (tx) => tx.query('update stock_balances set qty = 1000'))).rejects.toThrow(/permission denied/);
  });

  test('manager edits own layout only; bins with stock cannot be disabled', async () => {
    const { db, k1, k2, keeper, manager } = await setup();
    await stock(db, keeper, randomUUID(), k1, k1.products[0]!, k1.bins[0]!, 1);

    await asUser(db, manager, (tx) => tx.query('update bins set is_active = false where id = $1', [k1.bins[1]]));
    await expect(
      asUser(db, manager, (tx) => tx.query('update bins set is_active = false where id = $1', [k1.bins[0]])),
    ).rejects.toThrow('bin_has_stock');
    const other = await asUser(db, manager, (tx) => tx.query('update bins set is_active = false where id = $1', [k2.bins[0]]));
    expect(other.affectedRows).toBe(0);
    await expect(
      asUser(db, keeper, async (tx) => (await tx.query('update bins set code = $2 where id = $1', [k1.bins[2], 'X'])).affectedRows),
    ).resolves.toBe(0);

    // Видалення стелажа з товаром упирається в залишок.
    await expect(
      asUser(db, manager, (tx) => tx.query('update racks set deleted_at = now() where warehouse_id = $1', [k1.warehouseId])),
    ).rejects.toThrow('bin_has_stock');
  });
});

describe('inventory', () => {
  test('expected qty is taken at the moment the bin was counted', async () => {
    const { db, k1, keeper, manager } = await setup();
    const [p1, p2] = k1.products as [string, string];
    const bin = k1.bins[0]!;
    const devA = randomUUID();
    const devB = randomUUID();
    const t0 = Date.parse('2026-12-11T08:00:00Z');
    const at = (min: number) => new Date(t0 + min * 60_000);

    // Стартовий залишок: p1 = 10, p2 = 3.
    await push(db, keeper, devA, [
      mv(keeper, devA, { product_id: p1, to_bin_id: k1.receivingBin, qty_base: 10 }, at(0)),
      mv(keeper, devA, { product_id: p1, from_bin_id: k1.receivingBin, to_bin_id: bin, qty_base: 10 }, at(1)),
      mv(keeper, devA, { product_id: p2, to_bin_id: k1.receivingBin, qty_base: 3 }, at(2)),
      mv(keeper, devA, { product_id: p2, from_bin_id: k1.receivingBin, to_bin_id: bin, qty_base: 3 }, at(3)),
    ]);
    const inv = (await db.query<{ id: string }>(
      `insert into documents (type, warehouse_id) values ('inventory', $1) returning id`,
      [k1.warehouseId],
    )).rows[0]!.id;

    // Телефон B (офлайн): о 08:20 забрав 2 шт p1 — до перерахунку. О 08:40 — ще 1 шт, після.
    const before = mv(manager, devB, { product_id: p1, from_bin_id: bin, to_bin_id: k1.shippingBin, qty_base: 2 }, at(20));
    const after = mv(manager, devB, { product_id: p1, from_bin_id: bin, to_bin_id: k1.shippingBin, qty_base: 1 }, at(40));
    // Телефон A о 08:30 перерахував комірку: p1 = 7 (одна штука зникла), p2 не знайдено.
    seqByDevice.set(devA, (seqByDevice.get(devA) ?? 0) + 1);
    const count = {
      id: uuidv7(at(30).getTime()),
      document_id: inv,
      bin_id: bin,
      user_id: keeper,
      device_seq: seqByDevice.get(devA),
      counted_at_device: at(30).toISOString(),
      lines: [{ product_id: p1, qty: 7 }],
    };
    expect((await push(db, keeper, devA, [], [count])).results[0]!.status).toBe('accepted');
    expect((await push(db, manager, devB, [before, after])).results.map((r) => r.status)).toEqual(['accepted', 'accepted']);

    const diff = await db.query<{ product_id: string; expected: number; counted: number; diff: number }>(
      'select product_id, expected, counted, diff from inventory_diff($1) order by product_id',
      [inv],
    );
    const by = Object.fromEntries(diff.rows.map((r) => [r.product_id, r]));
    expect(by[p1]).toMatchObject({ expected: 8, counted: 7, diff: -1 });
    expect(by[p2]).toMatchObject({ expected: 3, counted: 0, diff: -3 });
  });
});
