import { describe, expect, test } from 'vitest';
import { createDb, createUser, rpc } from './harness';

describe('sync_epoch', () => {
  test('стабільна між викликами, змінюється лише оновленням sync_meta; таблицю напряму не читають', async () => {
    const db = await createDb();
    const user = await createUser(db);
    const first = await rpc<string>(db, user, 'sync_epoch', {});
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(await rpc<string>(db, user, 'sync_epoch', {})).toBe(first);
    await db.exec('update public.sync_meta set epoch = gen_random_uuid()');
    expect(await rpc<string>(db, user, 'sync_epoch', {})).not.toBe(first);
    await expect(
      db.transaction(async (tx) => {
        await tx.exec('set local role anon');
        await tx.query('select public.sync_epoch()');
      }),
    ).rejects.toThrow(/permission denied/);
  });
});
