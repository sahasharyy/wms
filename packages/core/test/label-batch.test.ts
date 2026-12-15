import { describe, expect, test } from 'vitest';
import { MAX_BATCH_QTY, addToBatch, parseBatchQty, parseBatchText } from '../src/label-batch';

describe('друк за списком артикулів', () => {
  test('кількість — ціле від 1 до межі', () => {
    expect(parseBatchQty(' 12 ')).toBe(12);
    expect(parseBatchQty('0')).toBeNull();
    expect(parseBatchQty('2.5')).toBeNull();
    expect(parseBatchQty('-1')).toBeNull();
    expect(parseBatchQty('')).toBeNull();
    expect(parseBatchQty(String(MAX_BATCH_QTY + 1))).toBeNull();
  });

  test('повторний артикул додає кількість до наявного рядка, порядок зберігається', () => {
    let rows = addToBatch([], 'a', 3);
    rows = addToBatch(rows, 'b', 1);
    rows = addToBatch(rows, 'a', 2);
    expect(rows).toEqual([
      { productId: 'a', qty: 5 },
      { productId: 'b', qty: 1 },
    ]);
    expect(addToBatch([{ productId: 'a', qty: 999 }], 'a', 5)).toEqual([{ productId: 'a', qty: MAX_BATCH_QTY }]);
  });

  test('вставка з Excel, через крапку з комою, пробіл і без кількості', () => {
    expect(parseBatchText('SKU-1\t5\r\nSKU 2;3\n\nM66831.36WI 10\n26153\nX-1\tабв')).toEqual([
      { code: 'SKU-1', qty: 5 },
      { code: 'SKU 2', qty: 3 },
      { code: 'M66831.36WI', qty: 10 },
      { code: '26153', qty: null },
      { code: 'X-1', qty: null, badQty: 'абв' },
    ]);
  });
});
