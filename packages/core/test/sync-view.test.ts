import { describe, expect, test } from 'vitest';
import { MemoryOutboxStorage, MemoryReplica, Outbox, SyncClient, balanceKey, localBalances, type OutboxEntry, type PushBatch, type SyncTransport } from '../src/index';

const P = 'p1';
const RCV = 'b1';

/** Сервер на один товар: приймає рухи в RCV і віддає залишок. */
function server(): SyncTransport {
  let seq = 0;
  let qty = 0;
  return {
    push: async (batch: PushBatch) => ({
      server_time: new Date().toISOString(),
      results: batch.movements.map((m) => {
        qty += m.qty_base;
        return { id: m.id, status: 'accepted' as const, server_seq: ++seq };
      }),
    }),
    pull: async () => ({
      changes: [{ seq, table: 'stock_balances' as const, row: { product_id: P, bin_id: RCV, warehouse_id: 'w1', qty } }],
      cursor: seq,
      has_more: false,
      server_time: new Date().toISOString(),
    }),
  };
}

describe('залишок на екрані під час синхронізації', () => {
  test('щойно прийнятий рух не рахується двічі, поки цикл ще триває', async () => {
    const outbox = new Outbox(new MemoryOutboxStorage(), { userId: () => 'u1' });
    const replica = new MemoryReplica();
    // Екран бачить чергу такою, якою її востаннє передали, а копію складу — завжди поточну.
    let onScreen: OutboxEntry[] = [];
    const show = async () => void (onScreen = await outbox.entries());
    const seen: number[] = [];
    const look = () => seen.push(localBalances(replica.balances(), replica.currentCursor, onScreen).get(balanceKey(P, RCV)) ?? 0);

    const apply = replica.applyChanges.bind(replica);
    replica.applyChanges = async (...args) => {
      await apply(...args);
      look();
    };
    const client = new SyncClient({ outbox, replica, transport: server(), deviceId: 'd1', warehouseId: 'w1', onPushed: show });

    await outbox.recordMovement({ product_id: P, from_bin_id: null, to_bin_id: RCV, qty_base: 10 });
    await show();
    look();
    await client.sync();
    expect(seen).toEqual([10, 10]);
  });
});
