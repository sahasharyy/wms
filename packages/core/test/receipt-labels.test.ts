import { describe, expect, it } from 'vitest';
import { defaultLabelCounts, expandLabelCounts, MAX_LABELS_PER_ENTRY, type PlanProduct } from '../src/receipt-labels';

const bolts: PlanProduct = {
  id: 'p1',
  pack_units: [
    { id: 'box12', factor: 12, is_active: true },
    { id: 'box100', factor: 100, is_active: true },
    { id: 'old10', factor: 10, is_active: false },
  ],
};
const loose: PlanProduct = { id: 'p2', pack_units: [] };

describe('defaultLabelCounts', () => {
  it('цілі коробки найбільшої упаковки, що вміщається, і етикетки товару на залишок', () => {
    expect(defaultLabelCounts({ product_id: 'p1', qty_expected: 120 }, bolts)).toEqual([{ product_id: 'p1', pack_unit_id: 'box100', count: 1 }, { product_id: 'p1', pack_unit_id: null, count: 20 }]);
    expect(defaultLabelCounts({ product_id: 'p1', qty_expected: 36 }, bolts)).toEqual([{ product_id: 'p1', pack_unit_id: 'box12', count: 3 }]);
    expect(defaultLabelCounts({ product_id: 'p1', qty_expected: 5 }, bolts)).toEqual([{ product_id: 'p1', pack_unit_id: null, count: 5 }]);
  });

  it('деактивовану упаковку не пропонує; без упаковок — етикетка на кожну одиницю', () => {
    expect(defaultLabelCounts({ product_id: 'p1', qty_expected: 10 }, bolts)).toEqual([{ product_id: 'p1', pack_unit_id: null, count: 10 }]);
    expect(defaultLabelCounts({ product_id: 'p2', qty_expected: 3 }, loose)).toEqual([{ product_id: 'p2', pack_unit_id: null, count: 3 }]);
  });

  it('приймання всліпу або нуль — одна етикетка товару; величезна кількість обмежена', () => {
    expect(defaultLabelCounts({ product_id: 'p2', qty_expected: null }, loose)).toEqual([{ product_id: 'p2', pack_unit_id: null, count: 1 }]);
    expect(defaultLabelCounts({ product_id: 'p2', qty_expected: 0 }, loose)).toEqual([{ product_id: 'p2', pack_unit_id: null, count: 1 }]);
    expect(defaultLabelCounts({ product_id: 'p2', qty_expected: 1_000_000 }, loose)[0]!.count).toBe(MAX_LABELS_PER_ENTRY);
  });
});

describe('expandLabelCounts', () => {
  it('повторює етикетку count разів, пропускає нулі, від’ємні й невідомі', () => {
    const out = expandLabelCounts(
      [
        { product_id: 'p1', pack_unit_id: 'box12', count: 2 },
        { product_id: 'p1', pack_unit_id: null, count: 0 },
        { product_id: 'p2', pack_unit_id: null, count: -3 },
        { product_id: 'zz', pack_unit_id: null, count: 4 },
        { product_id: 'p2', pack_unit_id: null, count: 1.9 },
      ],
      (c) => (c.product_id === 'zz' ? undefined : `${c.product_id}/${c.pack_unit_id ?? '-'}`),
    );
    expect(out).toEqual(['p1/box12', 'p1/box12', 'p2/-']);
  });
});
