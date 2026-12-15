import { describe, expect, test } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Outbox, balanceKey, localBalances, uuidv7 } from '@wms/core';
import { SqliteOutboxStorage, SqliteReplica, getOrCreateDeviceId, migrate } from '@wms/local-db';
import { openNodeDriver } from './node-driver';

const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'wms-')), 'phone.db');

describe('local SQLite database', () => {
  test('queue survives an app restart, device_seq keeps growing', async () => {
    const file = tmpFile();
    let db = openNodeDriver(file);
    await migrate(db);
    const deviceId = await getOrCreateDeviceId(db, () => uuidv7());
    let outbox = new Outbox(new SqliteOutboxStorage(db), { userId: () => 'u1' });
    await outbox.recordMovement({ product_id: 'p', from_bin_id: null, to_bin_id: 'b', qty_base: 3 });
    await outbox.recordMovement({ product_id: 'p', from_bin_id: 'b', to_bin_id: 'c', qty_base: 1 });
    db.close();

    // Телефон розрядився й перезапустився.
    db = openNodeDriver(file);
    await migrate(db);
    expect(await getOrCreateDeviceId(db, () => 'other')).toBe(deviceId);
    outbox = new Outbox(new SqliteOutboxStorage(db), { userId: () => 'u1' });
    const m3 = await outbox.recordMovement({ product_id: 'p', from_bin_id: 'c', to_bin_id: 'b', qty_base: 1 });
    expect(m3.device_seq).toBe(3);
    const entries = await outbox.entries();
    expect(entries.map((e) => e.record.device_seq)).toEqual([1, 2, 3]);

    await outbox.applyPushResults([
      { id: entries[0]!.record.id, status: 'accepted', server_seq: 10 },
      { id: entries[1]!.record.id, status: 'rejected', error: 'no_access' },
    ]);
    expect(await outbox.stats()).toEqual({ pending: 1, sent: 1, rejected: 1 });
    expect(await outbox.prune(10)).toBe(1);
    expect(await new SqliteOutboxStorage(db).pendingCount()).toBe(1);
    db.close();
  });

  test('concurrent appends get unique sequence numbers', async () => {
    const db = openNodeDriver(tmpFile());
    await migrate(db);
    const outbox = new Outbox(new SqliteOutboxStorage(db), { userId: () => 'u1' });
    const recs = await Promise.all(
      Array.from({ length: 50 }, (_, i) => outbox.recordMovement({ product_id: 'p', from_bin_id: null, to_bin_id: `b${i}`, qty_base: 1 })),
    );
    expect(new Set(recs.map((r) => r.device_seq)).size).toBe(50);
    db.close();
  });

  test('replica persists rows, labels and cursor atomically; reset clears it', async () => {
    const file = tmpFile();
    let db = openNodeDriver(file);
    await migrate(db);
    let replica = await SqliteReplica.open(db);
    await replica.applyChanges(
      [
        { table: 'zones', seq: 1, row: { id: 'z1', type: 'storage' } },
        { table: 'bins', seq: 2, row: { id: 'b1', zone_id: 'z1', warehouse_id: 'w', code: 'A-01-1-1', label: 'AAAAAAAA', is_active: true } },
        { table: 'products', seq: 3, row: { id: 'p1', sku: 'S-1', name: 'Т', label: 'PPPPPPPP', is_active: true } },
        { table: 'stock_balances', seq: 4, row: { product_id: 'p1', bin_id: 'b1', warehouse_id: 'w', qty: 5 } },
      ],
      4,
      '2026-12-11T10:00:00Z',
    );
    // Мітку оновлено не буде (вона незмінна), але рядок — так.
    await replica.applyChanges(
      [{ table: 'stock_balances', seq: 5, row: { product_id: 'p1', bin_id: 'b1', warehouse_id: 'w', qty: 7 } }],
      5,
      '2026-12-11T10:01:00Z',
    );
    db.close();

    db = openNodeDriver(file);
    replica = await SqliteReplica.open(db);
    expect(await replica.cursor()).toBe(5);
    expect(replica.lastSyncAt).toBe('2026-12-11T10:01:00Z');
    expect(replica.binByLabel('AAAAAAAA')?.code).toBe('A-01-1-1');
    expect(replica.productByLabel('PPPPPPPP')?.sku).toBe('S-1');
    expect(replica.zoneTypeOfBin('b1')).toBe('storage');
    expect(replica.findByText(' a-01-1-1 ', 'w').bin?.id).toBe('b1');
    expect(replica.findByText('s-1', 'w').product?.id).toBe('p1');
    expect(localBalances(replica.balances('w'), 5, []).get(balanceKey('p1', 'b1'))).toBe(7);

    await replica.reset();
    expect(await replica.cursor()).toBe(0);
    expect((await SqliteReplica.open(db)).rows('bins')).toEqual([]);
    db.close();
  });

  test('deleted rows from the server disappear from the replica and stay gone after restart', async () => {
    const file = tmpFile();
    let db = openNodeDriver(file);
    await migrate(db);
    let replica = await SqliteReplica.open(db);
    const doc = { id: 'd1', type: 'receipt', warehouse_id: 'w', counterpart_warehouse_id: null, status: 'open', number: 'ПР-1', note: '', external_ref: null, created_at: '2026-12-12T08:00:00Z' };
    await replica.applyChanges(
      [
        { table: 'documents', seq: 1, row: doc },
        { table: 'document_lines', seq: 2, row: { id: 'l1', document_id: 'd1', line_no: 1, product_id: 'p1', bin_id: null, qty_expected: 5 } },
        { table: 'document_lines', seq: 3, row: { id: 'l2', document_id: 'd1', line_no: 2, product_id: 'p2', bin_id: null, qty_expected: null } },
      ],
      3,
      '2026-12-12T08:00:00Z',
    );
    expect(replica.documentLines('d1').map((l) => l.id)).toEqual(['l1', 'l2']);
    await replica.applyChanges(
      [
        { table: 'documents', seq: 4, row: { ...doc, note: 'змінено' } },
        { table: 'deleted', seq: 5, row: { table: 'document_lines', id: 'l1' } },
      ],
      5,
      '2026-12-12T08:05:00Z',
    );
    expect(replica.documentLines('d1').map((l) => l.id)).toEqual(['l2']);
    db.close();

    db = openNodeDriver(file);
    replica = await SqliteReplica.open(db);
    expect(replica.documentLines('d1').map((l) => l.id)).toEqual(['l2']);
    expect(replica.openDocuments('w', 'receipt').map((d) => d.number)).toEqual(['ПР-1']);
    db.close();
  });

  test('failed transaction leaves nothing behind', async () => {
    const db = openNodeDriver(tmpFile());
    await migrate(db);
    const storage = new SqliteOutboxStorage(db);
    await expect(
      storage.appendWithSeq(() => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const outbox = new Outbox(storage, { userId: () => 'u1' });
    const r = await outbox.recordMovement({ product_id: 'p', from_bin_id: null, to_bin_id: 'b', qty_base: 1 });
    expect(r.device_seq).toBe(1);
    db.close();
  });
});
