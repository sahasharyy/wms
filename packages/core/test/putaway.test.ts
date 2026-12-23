import { describe, expect, test } from 'vitest';
import { balanceKey, putawayHints, type PlacedBin, type RackPlace, type ZoneType } from '@wms/core';

const W = 'w';
const bin = (id: string, rack: string | null, level: number | null, position: number | null, extra: Partial<PlacedBin> = {}): PlacedBin => ({
  id,
  warehouse_id: W,
  zone_id: 'z-a',
  rack_id: rack,
  level,
  position,
  code: id.toUpperCase(),
  label: id,
  is_active: true,
  ...extra,
});
const zones: Record<string, ZoneType> = { 'z-a': 'storage', 'z-rcv': 'receiving' };
const racks = new Map<string, RackPlace>([
  ['r1', { id: 'r1', x: 0, y: 0 }],
  ['r2', { id: 'r2', x: 2, y: 0 }],
  ['r9', { id: 'r9', x: 40, y: 0 }],
]);
const bins = [
  bin('a1', 'r1', 1, 1),
  bin('a2', 'r1', 1, 2),
  bin('a3', 'r1', 2, 1),
  bin('a4', 'r1', 1, 3),
  bin('b1', 'r2', 1, 1),
  bin('z1', 'r9', 1, 1),
  bin('off', 'r1', 1, 4, { is_active: false }),
  bin('rcv', null, null, null, { zone_id: 'z-rcv' }),
  bin('other', 'r1', 1, 5, { warehouse_id: 'w2' }),
];
const hints = (balances: Array<[string, string, number]>, limit?: number) =>
  putawayHints({
    productId: 'bolt',
    warehouseId: W,
    bins,
    racks,
    zoneTypeOf: (z) => zones[z],
    balances: new Map(balances.map(([p, b, q]) => [balanceKey(p, b), q])),
    limit,
  });

describe('putawayHints', () => {
  test('bins with the product first (more stock first), then empty bins nearest to them', () => {
    const h = hints([
      ['bolt', 'a1', 10],
      ['bolt', 'b1', 40],
      ['bolt', 'rcv', 100], // зона приймання — не підказка
      ['nut', 'a2', 3], // зайнята іншим товаром
    ]);
    expect(h.withProduct.map((x) => [x.bin.id, x.qty])).toEqual([
      ['b1', 40],
      ['a1', 10],
    ]);
    // a4 (той самий стелаж, позиція +2 = 1) і a3 (рівень вище = 1); рівнем нижче вигідніше при рівній відстані.
    expect(h.emptyNearby.map((b) => b.id)).toEqual(['a4', 'a3', 'z1']);
  });

  test('without the product anywhere: empty bins, lower levels first; inactive and foreign bins never', () => {
    const h = hints([], 10);
    expect(h.withProduct).toEqual([]);
    expect(h.emptyNearby.map((b) => b.id)).toEqual(['A1', 'A2', 'A4', 'B1', 'Z1', 'A3'].map((c) => c.toLowerCase()));
  });

  test('a bin with a negative balance is neither a location nor empty', () => {
    const h = hints([['bolt', 'a1', -2]], 10);
    expect(h.withProduct).toEqual([]);
    expect(h.emptyNearby.map((b) => b.id)).not.toContain('a1');
  });

  test('floor places use their own coordinates on the plan', () => {
    const near = bin('p-near', null, null, null, { x: 2, y: 1 });
    const far = bin('p-far', null, null, null, { x: 30, y: 0 });
    const unplaced = bin('p-none', null, null, null);
    const h = putawayHints({
      productId: 'bolt', warehouseId: W, racks, zoneTypeOf: (z) => zones[z], limit: 4,
      bins: [unplaced, far, near, bin('a1', 'r1', 1, 1), bin('z1', 'r9', 1, 1)],
      balances: new Map([[balanceKey('bolt', 'a1'), 1]]),
    });
    expect(h.emptyNearby.map((b) => b.id)).toEqual(['p-near', 'p-far', 'z1', 'p-none']);
    // І навпаки: товар лежить на підлозі — найближчий порожній стелаж поруч.
    const back = putawayHints({
      productId: 'bolt', warehouseId: W, racks, zoneTypeOf: (z) => zones[z], limit: 1,
      bins: [far, bin('a1', 'r1', 1, 1), bin('z1', 'r9', 1, 1)],
      balances: new Map([[balanceKey('bolt', 'p-far'), 1]]),
    });
    expect(back.emptyNearby.map((b) => b.id)).toEqual(['z1']);
  });
});
