import { describe, expect, test } from 'vitest';
import {
  MemoryOutboxStorage,
  Outbox,
  OutboxError,
  ScanSession,
  balanceKey,
  documentProgress,
  encodeQr,
  formatQty,
  generateLabel,
  isValidLabel,
  localBalances,
  parseQr,
  toBaseQty,
  uk,
  uuidv7,
  type BinRow,
  type PackUnitRow,
  type ProductRow,
  type ZoneType,
} from '@wms/core';

describe('uuidv7', () => {
  test('version, variant and time ordering', () => {
    const a = uuidv7(1_700_000_000_000);
    const b = uuidv7(1_700_000_000_001);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a < b).toBe(true);
    expect(a.slice(0, 13)).toBe('018bcfe5-6800');
  });
});

describe('labels and QR', () => {
  test('generated labels are valid and use the Crockford alphabet', () => {
    for (let i = 0; i < 200; i++) {
      const l = generateLabel();
      expect(isValidLabel(l)).toBe(true);
      expect(l).not.toMatch(/[ILOU]/);
    }
  });

  test('encode → parse round trip', () => {
    expect(parseQr(encodeQr('bin', '7KQ2M9XA'))).toEqual({ kind: 'bin', label: '7KQ2M9XA' });
    expect(parseQr('K:5D0Y7R3M')).toEqual({ kind: 'pack', label: '5D0Y7R3M' });
  });

  test('tolerates manual input: case, spaces, dashes, I/L/O', () => {
    expect(parseQr('  b: 7kq2-m9xa ')).toEqual({ kind: 'bin', label: '7KQ2M9XA' });
    expect(parseQr('P:9TQW4H2B')).toEqual({ kind: 'product', label: '9TQW4H2B' });
    expect(parseQr('p:OILT4H2B')).toEqual({ kind: 'product', label: '011T4H2B' });
  });

  test('rejects foreign codes, old formats and quantity-in-code', () => {
    expect(parseQr('B:A-03-2-4').kind).toBe('unknown');
    expect(parseQr('K:GB-115.882:12').kind).toBe('unknown');
    expect(parseQr('https://example.com').kind).toBe('unknown');
    expect(parseQr('4820000000000').kind).toBe('unknown');
    expect(() => encodeQr('bin', 'bad')).toThrow();
  });
});

describe('units', () => {
  test('pack to base', () => {
    expect(toBaseQty(3, 12)).toBe(36);
    expect(toBaseQty(5)).toBe(5);
    expect(() => toBaseQty(0)).toThrow(RangeError);
    expect(() => toBaseQty(1.5)).toThrow(RangeError);
    expect(() => toBaseQty(2, 0)).toThrow(RangeError);
  });

  test('format', () => {
    const packs = [{ name: 'Коробка', factor: 12 }];
    expect(formatQty(27, packs)).toBe('2 × Коробка + 3 шт (27 шт)');
    expect(formatQty(24, packs)).toBe('2 × Коробка');
    expect(formatQty(5)).toBe('5 шт');
    expect(formatQty(0, packs)).toBe('0 шт');
  });
});

describe('outbox and local balances', () => {
  const P = 'p1';
  const A = 'binA';
  const B = 'binB';

  const make = () => {
    let t = Date.parse('2026-12-11T08:00:00Z');
    return new Outbox(new MemoryOutboxStorage(), { userId: () => 'u1', clock: () => new Date((t += 1000)) });
  };

  test('assigns increasing device_seq and validates drafts', async () => {
    const ob = make();
    const m1 = await ob.recordMovement({ product_id: P, from_bin_id: null, to_bin_id: A, qty_base: 10 });
    const m2 = await ob.recordMovement({ product_id: P, from_bin_id: A, to_bin_id: B, qty_base: 4 });
    expect([m1.device_seq, m2.device_seq]).toEqual([1, 2]);
    expect(m1.id < m2.id).toBe(true);
    await expect(ob.recordMovement({ product_id: P, from_bin_id: A, to_bin_id: A, qty_base: 1 })).rejects.toThrow(OutboxError);
    await expect(ob.recordMovement({ product_id: P, from_bin_id: null, to_bin_id: null, qty_base: 1 })).rejects.toThrow('no_bins');
    await expect(ob.recordMovement({ product_id: P, from_bin_id: A, to_bin_id: B, qty_base: 0 })).rejects.toThrow('qty_invalid');
  });

  test('overlay counts pending and not-yet-pulled sent entries, skips rejected', async () => {
    const ob = make();
    const m1 = await ob.recordMovement({ product_id: P, from_bin_id: null, to_bin_id: A, qty_base: 10 });
    const m2 = await ob.recordMovement({ product_id: P, from_bin_id: A, to_bin_id: B, qty_base: 4 });
    const m3 = await ob.recordMovement({ product_id: P, from_bin_id: B, to_bin_id: null, qty_base: 1 });

    let bal = localBalances(new Map(), 0, await ob.entries());
    expect(bal.get(balanceKey(P, A))).toBe(6);
    expect(bal.get(balanceKey(P, B))).toBe(3);

    await ob.applyPushResults([
      { id: m1.id, status: 'accepted', server_seq: 101 },
      { id: m2.id, status: 'accepted', server_seq: 105 },
      { id: m3.id, status: 'rejected', error: 'writeoff_not_from_shipping' },
    ]);
    // Знімок із курсором 103 уже містить m1, але ще не m2.
    const snapshot = new Map([[balanceKey(P, A), 10]]);
    bal = localBalances(snapshot, 103, await ob.entries());
    expect(bal.get(balanceKey(P, A))).toBe(6);
    expect(bal.get(balanceKey(P, B))).toBe(4);

    expect(await ob.prune(103)).toBe(1);
    expect(await ob.stats()).toEqual({ pending: 0, sent: 1, rejected: 1 });
  });

  test('bin count validation', async () => {
    const ob = make();
    await expect(
      ob.recordBinCount({ document_id: 'd', bin_id: A, lines: [{ product_id: P, qty: 1 }, { product_id: P, qty: 2 }] }),
    ).rejects.toThrow('duplicate_product');
    const c = await ob.recordBinCount({ document_id: 'd', bin_id: A, lines: [] });
    expect(c.device_seq).toBe(1);
  });
});

describe('scan session', () => {
  const WH = 'wh1';
  const bins: BinRow[] = [
    { id: 'b1', warehouse_id: WH, zone_id: 'z', rack_id: 'r', code: 'A-01-1-1', label: 'B1B1B1B1', is_active: true },
    { id: 'b2', warehouse_id: WH, zone_id: 'z', rack_id: 'r', code: 'A-01-1-2', label: 'B2B2B2B2', is_active: true },
    { id: 'b3', warehouse_id: 'wh2', zone_id: 'z2', rack_id: null, code: 'RCV', label: 'B3B3B3B3', is_active: true },
    { id: 'b4', warehouse_id: WH, zone_id: 'z', rack_id: 'r', code: 'A-01-1-3', label: 'B4B4B4B4', is_active: false },
  ];
  const products: ProductRow[] = [
    { id: 'p1', sku: 'S1', name: 'Товар 1', base_unit: 'шт', label: 'P1P1P1P1', is_active: true },
    { id: 'p2', sku: 'S2', name: 'Товар 2', base_unit: 'шт', label: 'P2P2P2P2', is_active: true },
  ];
  const packs: PackUnitRow[] = [
    { id: 'k1', product_id: 'p1', name: 'Коробка', factor: 12, label: 'K1K1K1K1', is_active: true },
    { id: 'k0', product_id: 'p1', name: 'Коробка', factor: 10, label: 'K0K0K0K0', is_active: false },
  ];
  const lookup = {
    binByLabel: (l: string) => bins.find((b) => b.label === l),
    productByLabel: (l: string) => products.find((p) => p.label === l),
    packByLabel: (l: string) => packs.find((p) => p.label === l),
    product: (id: string) => products.find((p) => p.id === id),
  };

  test('product without bin is refused; bin stays active for following items', () => {
    const s = new ScanSession(lookup, WH);
    expect(s.scan('P:P1P1P1P1')).toEqual({ type: 'error', code: 'scan_bin_first' });
    expect(s.scan('B:B1B1B1B1')).toMatchObject({ type: 'bin', bin: { id: 'b1' } });
    expect(s.scan('P:P1P1P1P1')).toMatchObject({ type: 'item', bin: { id: 'b1' }, product: { id: 'p1' }, qty_base: 1 });
    expect(s.scan('P:P2P2P2P2')).toMatchObject({ type: 'item', bin: { id: 'b1' }, product: { id: 'p2' } });
  });

  test('pack scan gives qty by factor; deactivated pack is stale', () => {
    const s = new ScanSession(lookup, WH);
    s.scan('B:B1B1B1B1');
    expect(s.scan('K:K1K1K1K1')).toMatchObject({ type: 'item', product: { id: 'p1' }, qty_base: 12 });
    expect(s.scan('K:K0K0K0K0')).toEqual({ type: 'error', code: 'stale_pack' });
  });

  test('other warehouse, inactive bin, unknown code', () => {
    const s = new ScanSession(lookup, WH);
    expect(s.scan('B:B3B3B3B3')).toEqual({ type: 'error', code: 'other_warehouse' });
    expect(s.scan('B:B4B4B4B4')).toEqual({ type: 'error', code: 'inactive_bin' });
    expect(s.scan('B:ZZZZZZZZ')).toEqual({ type: 'error', code: 'not_found' });
    expect(s.scan('hello')).toEqual({ type: 'error', code: 'unknown_code' });
  });

  test('pick list expectation: wrong bin keeps the active one, wrong product refused', () => {
    const s = new ScanSession(lookup, WH);
    s.expect({ bin_id: 'b1', product_id: 'p1' });
    expect(s.scan('B:B2B2B2B2')).toEqual({ type: 'error', code: 'wrong_bin' });
    expect(s.activeBin).toBeNull();
    s.scan('B:B1B1B1B1');
    expect(s.scan('P:P2P2P2P2')).toEqual({ type: 'error', code: 'wrong_product' });
    expect(s.scan('P:P1P1P1P1')).toMatchObject({ type: 'item' });
  });
});

describe('document progress', () => {
  const zones: Record<string, ZoneType> = { rcv: 'receiving', shp: 'shipping', a1: 'storage', trn: 'transit' };
  const z = (id: string) => zones[id];
  const mv = (id: string, product_id: string, from: string | null, to: string | null, qty: number, rev: string | null = null) => ({
    id,
    product_id,
    from_bin_id: from,
    to_bin_id: to,
    qty_base: qty,
    document_id: 'D',
    reverses_movement_id: rev,
  });

  test('receipt from two storekeepers, with over-receipt, unplanned and a reversal', () => {
    const res = documentProgress(
      'D',
      'receipt',
      [
        { product_id: 'p1', qty_expected: 10 },
        { product_id: 'p2', qty_expected: 5 },
        { product_id: 'p3', qty_expected: 4 },
      ],
      [
        mv('m1', 'p1', null, 'rcv', 6),
        mv('m2', 'p1', null, 'rcv', 4),
        mv('m3', 'p2', null, 'rcv', 7),
        mv('m4', 'p9', null, 'rcv', 1),
        mv('m5', 'p2', 'rcv', null, 7, 'm3'),
        mv('m6', 'p2', null, 'rcv', 5),
        mv('m7', 'p1', 'rcv', 'a1', 10), // розміщення за тим самим документом не рахується як приймання
      ],
      z,
    );
    const by = Object.fromEntries(res.map((r) => [r.product_id, r]));
    expect(by.p1).toMatchObject({ done: 10, status: 'complete' });
    expect(by.p2).toMatchObject({ done: 5, status: 'complete' });
    expect(by.p3).toMatchObject({ done: 0, status: 'pending' });
    expect(by.p9).toMatchObject({ done: 1, status: 'unplanned' });
  });

  test('shipment counts only movements into shipping, not the final write-off', () => {
    const res = documentProgress(
      'D',
      'shipment',
      [{ product_id: 'p1', qty_expected: 5 }],
      [mv('m1', 'p1', 'a1', 'shp', 3), mv('m2', 'p1', 'shp', null, 3)],
      z,
    );
    expect(res).toEqual([{ product_id: 'p1', expected: 5, done: 3, status: 'partial' }]);
  });
});

describe('uk plural', () => {
  test('one / few / many including the teens', () => {
    const p = (n: number) => uk.plural(n, 'операція', 'операції', 'операцій');
    expect([1, 2, 4, 5, 11, 12, 14, 21, 22, 25, 101, 111].map((n) => `${n} ${p(n)}`)).toEqual([
      '1 операція',
      '2 операції',
      '4 операції',
      '5 операцій',
      '11 операцій',
      '12 операцій',
      '14 операцій',
      '21 операція',
      '22 операції',
      '25 операцій',
      '101 операція',
      '111 операцій',
    ]);
    expect(uk.syncStatus.pending(1)).toBe('1 операція очікує відправки');
    expect(uk.syncStatus.pending(3)).toBe('3 операції очікують відправки');
  });
});
