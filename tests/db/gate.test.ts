// Гейт 1 у симуляції: два телефони офлайн по 500 операцій із генератора гейту, синхронізація
// з обривом відповіді, звірка звітом gateReport із того, що лежить у базі.
import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  MemoryOutboxStorage,
  MemoryReplica,
  Outbox,
  SyncClient,
  gateLoadDrafts,
  gateReport,
  pickGateTargets,
  type PullResponse,
  type PushBatch,
  type PushResponse,
  type ServerDeviceRecord,
} from '@wms/core';
import { createDb, createUser, createWarehouse, rpc, type Db } from './harness';

function phone(db: Db, user: string, warehouseId: string) {
  const net = { online: true, dropNextPushResponse: false };
  const deviceId = randomUUID();
  const outbox = new Outbox(new MemoryOutboxStorage(), { userId: () => user });
  const replica = new MemoryReplica();
  const client = new SyncClient({
    outbox,
    replica,
    deviceId,
    deviceName: 'gate',
    warehouseId,
    transport: {
      async push(batch: PushBatch) {
        if (!net.online) throw new Error('offline');
        const res = await rpc<PushResponse>(db, user, 'push_batch', { p_batch: batch });
        if (net.dropNextPushResponse) {
          net.dropNextPushResponse = false;
          throw new Error('connection reset');
        }
        return res;
      },
      async pull(wh, since, limit) {
        if (!net.online) throw new Error('offline');
        return rpc<PullResponse>(db, user, 'pull_changes', { p_warehouse_id: wh, p_since: since, p_limit: limit });
      },
    },
  });
  return { net, deviceId, outbox, replica, client };
}

async function serverRecords(db: Db): Promise<ServerDeviceRecord[]> {
  const m = await db.query<{ device_id: string; device_seq: number }>('select device_id, device_seq::int as device_seq from movements');
  const r = await db.query<{ device_id: string; device_seq: number; error: string }>(
    `select device_id, (payload ->> 'device_seq')::int as device_seq, error from rejected_records`,
  );
  return [...m.rows.map((x) => ({ ...x, kind: 'movement' as const })), ...r.rows.map((x) => ({ ...x, kind: 'rejected' as const }))];
}

test('gate 1: two offline phones x 500 operations, no loss, no duplicates', async () => {
  const db = await createDb();
  const f = await createWarehouse(db, 'G1');
  const users = [await createUser(db, { warehouses: [[f.warehouseId, 'storekeeper']] }), await createUser(db, { warehouses: [[f.warehouseId, 'storekeeper']] })];
  const phones = users.map((u) => phone(db, u, f.warehouseId));

  // Вхід онлайн: довідник складу в локальній копії.
  for (const p of phones) await p.client.sync();
  // Офлайн: по 500 операцій.
  for (const p of phones) {
    p.net.online = false;
    const t = pickGateTargets(p.replica, f.warehouseId);
    expect(t).not.toBeNull();
    for (const d of gateLoadDrafts(500, t!)) await p.outbox.recordMovement(d);
    await expect(p.client.sync()).rejects.toThrow('offline');
  }
  // Мережа повертається; в одного телефона відповідь на перший пакет губиться.
  phones[0]!.net.online = true;
  phones[1]!.net.online = true;
  phones[0]!.net.dropNextPushResponse = true;
  await expect(phones[0]!.client.sync()).rejects.toThrow('connection reset');
  for (const p of phones) await p.client.sync();

  const expected = Object.fromEntries(phones.map((p) => [p.deviceId.slice(0, 8), 500]));
  const report = gateReport(await serverRecords(db), expected);
  expect(report.map((r) => [r.accepted, r.rejected, r.missing.length, r.duplicated.length, r.ok])).toEqual([
    [500, 0, 0, 0, true],
    [500, 0, 0, 0, true],
  ]);
  for (const p of phones) expect((await p.outbox.stats()).pending).toBe(0);
  const mismatches = await db.query('select * from stock_balance_mismatches()');
  expect(mismatches.rows).toEqual([]);
});
