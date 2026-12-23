import { describe, expect, test } from 'vitest';
import { formatRanges, gateLoadDrafts, gateReport, pickGateTargets, type BinRow, type ProductRow, type ServerDeviceRecord } from '@wms/core';

const bin = (id: string, code: string, extra: Partial<BinRow> = {}): BinRow =>
  ({ id, warehouse_id: 'wh', zone_id: id.startsWith('r') ? 'z-rcv' : 'z-a', rack_id: null, code, label: 'XXXXXXXX', is_active: true, ...extra }) as BinRow;
const product = (id: string, sku: string, is_active = true): ProductRow => ({ id, sku, name: sku, base_unit: 'шт', label: 'XXXXXXXX', is_active });

describe('pickGateTargets', () => {
  test('first active product by SKU, the receiving bin and the first storage bin by code', () => {
    const bins = [bin('a10', 'A-01-1-10'), bin('a2', 'A-01-1-2'), bin('a1', 'A-01-1-1', { is_active: false }), bin('rcv', 'RCV'), bin('x', 'A-00', { warehouse_id: 'other' })];
    const products = [product('p2', 'B'), product('p0', 'A', false), product('p1', 'AA')];
    const t = pickGateTargets(
      { rows: <T,>(table: 'bins' | 'products') => (table === 'bins' ? bins : products) as T[], zoneTypeOfBin: (id) => (id === 'rcv' ? 'receiving' : 'storage') },
      'wh',
    );
    expect([t?.product.id, t?.receivingBin.id, t?.storageBin.id]).toEqual(['p1', 'rcv', 'a2']);
  });

  test('null when the warehouse has no products yet', () => {
    expect(pickGateTargets({ rows: () => [], zoneTypeOfBin: () => undefined }, 'wh')).toBeNull();
  });
});

test('gateLoadDrafts alternates receipt and put-away of one piece', () => {
  const t = { product: product('p', 'P'), receivingBin: bin('rcv', 'RCV'), storageBin: bin('a1', 'A') };
  const d = gateLoadDrafts(5, t);
  expect(d.map((x) => `${x.from_bin_id ?? '∅'}→${x.to_bin_id}`)).toEqual(['∅→rcv', 'rcv→a1', '∅→rcv', 'rcv→a1', '∅→rcv']);
  expect(d.every((x) => x.qty_base === 1 && x.reason === 'gate1')).toBe(true);
  expect(() => gateLoadDrafts(0, t)).toThrow(RangeError);
});

test('formatRanges', () => {
  expect(formatRanges([9, 1, 2, 3, 7, 10, 3])).toBe('1–3, 7, 9–10');
  expect(formatRanges([])).toBe('');
});

describe('gateReport', () => {
  const mv = (device_id: string, device_seq: number): ServerDeviceRecord => ({ device_id, device_seq, kind: 'movement' });
  const range = (device: string, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => mv(device, from + i));

  test('all present exactly once is ok, matched by id prefix', () => {
    const [r] = gateReport(range('aaaa-1111', 1, 500), { AAAA: 500 });
    expect(r).toMatchObject({ device_id: 'aaaa-1111', expected: 500, accepted: 500, missing: [], ok: true });
  });

  test('missing, unexpected and rejected records fail the gate', () => {
    const recs = [...range('a', 1, 10).filter((r) => r.device_seq !== 4), mv('a', 12), { device_id: 'a', device_seq: 11, kind: 'rejected' as const, error: 'qty_invalid' }];
    const [r] = gateReport(recs, { a: 11 });
    expect(r).toMatchObject({ missing: [4], unexpected: [12], rejected: 1, rejectErrors: { qty_invalid: 1 }, ok: false });
  });

  test('duplicates are reported', () => {
    const [r] = gateReport([...range('a', 1, 3), mv('a', 2)]);
    expect(r).toMatchObject({ duplicated: [2], ok: false });
  });

  test('a phone that never reached the server is reported, not skipped', () => {
    const res = gateReport(range('a', 1, 3), { a: 3, bbbb: 500 });
    expect(res.map((r) => [r.device_id, r.ok, r.missing.length])).toEqual([
      ['a', true, 0],
      ['bbbb', false, 500],
    ]);
  });
});
