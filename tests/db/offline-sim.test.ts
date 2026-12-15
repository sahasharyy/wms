// Симуляція гейту 1: два телефони працюють офлайн, потім синхронізуються.
// Справжнє ядро (Outbox, SyncClient, MemoryReplica) проти справжньої схеми в PGlite.
import { describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  MemoryOutboxStorage,
  MemoryReplica,
  Outbox,
  ScanSession,
  SyncClient,
  balanceKey,
  encodeQr,
  localBalances,
  type BinRow,
  type PullResponse,
  type PushBatch,
  type PushResponse,
  type SyncTransport,
} from '@wms/core';
import { createDb, createUser, createWarehouse, rpc, type Db } from './harness';

class Network {
  online = true;
  /** Сервер виконав push, але відповідь не дійшла до телефона. */
  dropNextPushResponse = false;
  /** Інша база замість початкової (відновлення з копії). */
  server: Db | null = null;
}

function transport(db: Db, user: string, net: Network): SyncTransport {
  return {
    async epoch() {
      if (!net.online) throw new Error('offline');
      return rpc<string>(net.server ?? db, user, 'sync_epoch', {});
    },
    async push(batch: PushBatch) {
      if (!net.online) throw new Error('offline');
      const res = await rpc<PushResponse>(net.server ?? db, user, 'push_batch', { p_batch: batch });
      if (net.dropNextPushResponse) {
        net.dropNextPushResponse = false;
        throw new Error('connection reset');
      }
      return res;
    },
    async pull(warehouseId, since, limit) {
      if (!net.online) throw new Error('offline');
      return rpc<PullResponse>(net.server ?? db, user, 'pull_changes', { p_warehouse_id: warehouseId, p_since: since, p_limit: limit });
    },
  };
}

function phone(db: Db, user: string, warehouseId: string, name: string) {
  const net = new Network();
  const deviceId = randomUUID();
  const outbox = new Outbox(new MemoryOutboxStorage(), { userId: () => user });
  const replica = new MemoryReplica();
  const client = new SyncClient({
    outbox,
    replica,
    transport: transport(db, user, net),
    deviceId,
    deviceName: name,
    warehouseId,
    pushBatchSize: 200,
    pullPageSize: 500,
  });
  const view = async () => localBalances(replica.balances(warehouseId), await replica.cursor(), await outbox.entries());
  return { net, deviceId, outbox, replica, client, view };
}

/** Детермінований генератор, щоб падіння тесту відтворювалося. */
function lcg(seed: number) {
  let s = seed >>> 0;
  return (n: number) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s % n;
  };
}

async function serverBalances(db: Db, warehouseId: string): Promise<Map<string, number>> {
  const r = await db.query<{ product_id: string; bin_id: string; qty: number }>(
    'select product_id, bin_id, qty from stock_balances where warehouse_id = $1',
    [warehouseId],
  );
  return new Map(r.rows.map((x) => [balanceKey(x.product_id, x.bin_id), x.qty]));
}

const nonZero = (m: Map<string, number>) => new Map([...m].filter(([, v]) => v !== 0));

describe('offline simulation', () => {
  test('two phones, 500 offline operations each: no loss, no duplicates, same picture everywhere', async () => {
    const db = await createDb();
    const k1 = await createWarehouse(db, 'K1');
    const u1 = await createUser(db, { warehouses: [[k1.warehouseId, 'storekeeper']] });
    const u2 = await createUser(db, { warehouses: [[k1.warehouseId, 'storekeeper']] });
    const A = phone(db, u1, k1.warehouseId, 'Телефон А');
    const B = phone(db, u2, k1.warehouseId, 'Телефон Б');

    // Початкова синхронізація: довідники і лейаут.
    await A.client.sync();
    await B.client.sync();
    expect(A.replica.rows('bins').length).toBeGreaterThan(6);

    // Приймання через сканування: комірка зони приймання, потім товар.
    const scanA = new ScanSession(A.replica, k1.warehouseId);
    const rcv = A.replica.get<BinRow>('bins', k1.receivingBin)!;
    expect(scanA.scan(encodeQr('bin', rcv.label))).toMatchObject({ type: 'bin' });
    for (const p of k1.products) {
      const product = A.replica.product(p)!;
      const hit = scanA.scan(encodeQr('product', product.label));
      expect(hit.type).toBe('item');
      await A.outbox.recordMovement({ product_id: p, from_bin_id: null, to_bin_id: rcv.id, qty_base: 100 });
      await A.outbox.recordMovement({ product_id: p, from_bin_id: rcv.id, to_bin_id: k1.bins[0]!, qty_base: 100 });
    }
    await A.client.sync();
    await B.client.sync();
    expect((await B.view()).get(balanceKey(k1.products[0]!, k1.bins[0]!))).toBe(100);

    // Світло зникло.
    A.net.online = false;
    B.net.online = false;

    // Справжній конфлікт: обидва забирають увесь p0 з першої комірки у відвантаження.
    for (const ph of [A, B]) {
      await ph.outbox.recordMovement({
        product_id: k1.products[0]!,
        from_bin_id: k1.bins[0]!,
        to_bin_id: k1.shippingBin,
        qty_base: 100,
      });
    }

    // По 500 операцій на телефоні: переміщення з урахуванням того, що телефон бачить локально.
    const bins = k1.bins;
    for (const [ph, seed] of [
      [A, 1],
      [B, 2],
    ] as const) {
      const rnd = lcg(seed);
      let done = 0;
      while (done < 499) {
        const view = await ph.view();
        const candidates = [...view].filter(([k, q]) => q > 0 && bins.includes(k.split('|')[1]!));
        if (candidates.length === 0) break;
        const [key, qty] = candidates[rnd(candidates.length)]!;
        const [product, from] = key.split('|') as [string, string];
        let to = bins[rnd(bins.length)]!;
        if (to === from) to = bins[(bins.indexOf(from) + 1) % bins.length]!;
        await ph.outbox.recordMovement({ product_id: product, from_bin_id: from, to_bin_id: to, qty_base: 1 + rnd(qty) });
        done++;
      }
      expect(done).toBe(499);
    }
    expect((await A.outbox.stats()).pending).toBe(500);
    expect((await B.outbox.stats()).pending).toBe(500);

    // Синхронізація без мережі не губить чергу.
    await expect(A.client.sync()).rejects.toThrow('offline');
    expect((await A.outbox.stats()).pending).toBe(500);

    // Мережа повернулася, але відповідь на перший пакет А загубилася.
    A.net.online = true;
    B.net.online = true;
    A.net.dropNextPushResponse = true;
    await expect(A.client.sync()).rejects.toThrow('connection reset');
    expect((await A.outbox.stats()).pending).toBe(500);

    const t0 = performance.now();
    const ra = await A.client.sync();
    const syncMs = performance.now() - t0;
    expect(ra).toMatchObject({ accepted: 300, duplicates: 200, rejected: 0 });

    const rb = await B.client.sync();
    expect(rb).toMatchObject({ accepted: 500, duplicates: 0, rejected: 0 });
    await A.client.sync(); // забрати зміни Б

    // Нічого не загубилося й не задвоїлося.
    const count = await db.query<{ n: number }>('select count(*)::int as n from movements');
    expect(count.rows[0]!.n).toBe(6 + 1000);
    expect((await db.query('select * from stock_balance_mismatches()')).rows).toEqual([]);
    expect((await A.outbox.stats()).pending + (await A.outbox.stats()).sent).toBe(0);
    expect((await B.outbox.stats()).pending + (await B.outbox.stats()).sent).toBe(0);

    // Обидва телефони бачать те саме, що й сервер.
    const server = nonZero(await serverBalances(db, k1.warehouseId));
    expect(nonZero(await A.view())).toEqual(server);
    expect(nonZero(await B.view())).toEqual(server);

    // Кількість товару збережена: 300 прийнято, нічого не списано.
    const total = [...server.values()].reduce((a, b) => a + b, 0);
    expect(total).toBe(300);

    // Подвійний відбір дав від'ємний залишок і розбіжність, а не відмову.
    const shipped = server.get(balanceKey(k1.products[0]!, k1.shippingBin));
    expect(shipped).toBe(200);
    const disc = await db.query<{ product_id: string; bin_id: string }>(
      `select product_id, bin_id from discrepancies where cause = 'negative_balance' and status = 'open'`,
    );
    expect(disc.rows).toContainEqual({ product_id: k1.products[0], bin_id: k1.bins[0] });

    console.log(`sync of 500 queued operations (300 new + 200 retried): ${Math.round(syncMs)} ms in PGlite`);
  }, 300_000);

  test('a rejected operation stays visible on the phone and does not block the queue', async () => {
    const db = await createDb();
    const k1 = await createWarehouse(db, 'K1');
    const u1 = await createUser(db, { warehouses: [[k1.warehouseId, 'storekeeper']] });
    const A = phone(db, u1, k1.warehouseId, 'Телефон А');
    await A.client.sync();

    const bad = await A.outbox.recordMovement({ product_id: k1.products[0]!, from_bin_id: null, to_bin_id: k1.bins[0]!, qty_base: 5 });
    await A.outbox.recordMovement({ product_id: k1.products[0]!, from_bin_id: null, to_bin_id: k1.receivingBin, qty_base: 5 });
    const r = await A.client.sync();
    expect(r).toMatchObject({ accepted: 1, rejected: 1 });

    const entries = await A.outbox.entries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ state: 'rejected', error: 'external_receipt_not_in_receiving', record: { id: bad.id } });
    expect((await A.view()).get(balanceKey(k1.products[0]!, k1.receivingBin))).toBe(5);
    expect((await A.view()).get(balanceKey(k1.products[0]!, k1.bins[0]!))).toBeUndefined();

    const rej = await db.query<{ record_id: string }>('select record_id from rejected_records');
    expect(rej.rows).toEqual([{ record_id: bad.id }]);
  });

  test('після відновлення бази з копії телефон перезавантажує копію складу й повторно відправляє прийняте', async () => {
    const db = await createDb();
    const k1 = await createWarehouse(db, 'K1');
    const u1 = await createUser(db, { warehouses: [[k1.warehouseId, 'storekeeper']] });
    const A = phone(db, u1, k1.warehouseId, 'Телефон А');
    const p = k1.products[0]!;
    await A.outbox.recordMovement({ product_id: p, from_bin_id: null, to_bin_id: k1.receivingBin, qty_base: 10 });
    expect(await A.client.sync()).toMatchObject({ accepted: 1, epochReset: false });

    // Нічна копія: прихід 10 у ній є.
    const backup = await db.clone();

    // Після копії: ще 7 прийнято сервером, але відповідь на pull не дійшла — запис лишився «sent».
    await A.outbox.recordMovement({ product_id: p, from_bin_id: null, to_bin_id: k1.receivingBin, qty_base: 7 });
    const pull = A.client['o'].transport.pull;
    A.client['o'].transport.pull = async () => {
      throw new Error('connection reset');
    };
    await expect(A.client.sync()).rejects.toThrow('connection reset');
    A.client['o'].transport.pull = pull;
    expect((await A.outbox.entries()).map((e) => e.state)).toEqual(['sent']);

    // Аварія й відновлення з копії: нова епоха, sync_seq відкотився.
    await backup.exec('update public.sync_meta set epoch = gen_random_uuid()');
    A.net.server = backup as Db;
    const r = await A.client.sync();
    expect(r).toMatchObject({ epochReset: true, accepted: 1, duplicates: 0 });
    expect(nonZero(await serverBalances(backup as Db, k1.warehouseId))).toEqual(new Map([[balanceKey(p, k1.receivingBin), 17]]));
    expect(nonZero(await A.view())).toEqual(new Map([[balanceKey(p, k1.receivingBin), 17]]));
    expect(await A.outbox.entries()).toEqual([]);

    // Наступний цикл — та сама епоха, без перезавантаження.
    expect(await A.client.sync()).toMatchObject({ epochReset: false, accepted: 0 });
  });
});
