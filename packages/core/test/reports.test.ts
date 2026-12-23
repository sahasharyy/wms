import { describe, expect, it } from 'vitest';
import { clockSkewText, stockByProduct, turnoverByProduct } from '../src/reports';

describe('stockByProduct', () => {
  it('сумує комірки, рахує доступне і пропускає нулі', () => {
    const r = stockByProduct([
      { product_id: 'p1', bin_id: 'b1', qty: 5, reserved: 2 },
      { product_id: 'p1', bin_id: 'b2', qty: 10, reserved: 0 },
      { product_id: 'p2', bin_id: 'b1', qty: 0, reserved: 0 },
    ]);
    expect(r).toEqual([
      { product_id: 'p1', qty: 15, reserved: 2, available: 13, bins: [{ bin_id: 'b2', qty: 10, reserved: 0 }, { bin_id: 'b1', qty: 5, reserved: 2 }] },
    ]);
  });
});

describe('turnoverByProduct', () => {
  it('розділяє прихід, витрату й внутрішні переміщення складу', () => {
    const r = turnoverByProduct(
      [
        { product_id: 'p', from_warehouse_id: null, to_warehouse_id: 'k1', qty_base: 100 },
        { product_id: 'p', from_warehouse_id: 'k1', to_warehouse_id: 'k1', qty_base: 40 },
        { product_id: 'p', from_warehouse_id: 'k1', to_warehouse_id: 'k9', qty_base: 5 },
        { product_id: 'p', from_warehouse_id: 'k1', to_warehouse_id: null, qty_base: 20 },
        { product_id: 'p', from_warehouse_id: 'k9', to_warehouse_id: null, qty_base: 7 },
      ],
      'k1',
    );
    expect(r).toEqual([{ product_id: 'p', incoming: 100, outgoing: 25, internal: 40 }]);
  });
});

describe('clockSkewText', () => {
  it('людський опис розбіжності годинника', () => {
    expect(clockSkewText(null)).toBe('—');
    expect(clockSkewText(300)).toBe('точний');
    expect(clockSkewText(-42_000)).toBe('відстає на 42 с');
    expect(clockSkewText(7 * 60_000)).toBe('поспішає на 7 хв');
    expect(clockSkewText(3 * 86_400_000)).toBe('поспішає на 3 дн');
  });
});
