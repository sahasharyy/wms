import { describe, expect, it } from 'vitest';
import { liveDocumentProgress, type MovementRecord, type OutboxEntry } from '../src';

const doc = { id: 'd1', type: 'receipt' as const };
const zone = (bin: string) => (bin === 'rcv' ? ('receiving' as const) : ('storage' as const));
const mv = (id: string, product: string, qty: number, extra: Partial<MovementRecord> = {}): MovementRecord => ({
  id, product_id: product, from_bin_id: null, to_bin_id: 'rcv', qty_base: qty, document_id: 'd1', reason: null,
  reverses_movement_id: null, user_id: 'u', device_seq: 1, created_at_device: '2026-12-12T10:00:00Z', ...extra,
});
const entry = (record: MovementRecord, state: OutboxEntry['state'], server_seq?: number): OutboxEntry => ({ kind: 'movement', record, state, server_seq });

describe('liveDocumentProgress', () => {
  it('сервер + невідправлені й ще не врахованi у знімку рухи; врахованих двічі не рахує', () => {
    const progress = liveDocumentProgress(
      doc,
      [{ product_id: 'p1', qty_expected: 10 }, { product_id: 'p2', qty_expected: null }],
      [{ product_id: 'p1', qty_done: 4 }],
      100,
      [
        entry(mv('a', 'p1', 4), 'sent', 90), // уже в знімку (server_seq ≤ курсор)
        entry(mv('b', 'p1', 2), 'sent', 120), // прийнято, але знімок ще старий
        entry(mv('c', 'p1', 5), 'pending'),
        entry(mv('d', 'p3', 1), 'pending'), // товару немає в документі
        entry(mv('e', 'p1', 9), 'rejected'),
        entry(mv('f', 'p1', 1, { document_id: 'other' }), 'pending'),
        entry(mv('g', 'p1', 3, { from_bin_id: 'rcv', to_bin_id: 'a-1' }), 'pending'), // розміщення не є прийманням
      ],
      zone,
    );
    expect(progress).toEqual([
      { product_id: 'p1', expected: 10, done: 11, status: 'over' },
      { product_id: 'p2', expected: null, done: 0, status: 'pending' },
      { product_id: 'p3', expected: null, done: 1, status: 'unplanned' },
    ]);
  });
});
