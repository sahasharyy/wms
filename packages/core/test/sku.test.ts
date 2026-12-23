import { describe, expect, test } from 'vitest';
import { findBySku, parseProductSheet, productMatchesQuery, skuMatch, skuWithHistory, MemoryReplica } from '../src';

const paint = { id: 'p1', sku: 'NEW-1', name: 'Фарба', old_skus: ['OLD-1'] };
const lak = { id: 'p2', sku: 'OLD-1X', name: 'Лак', old_skus: [] };

describe('артикул з історією', () => {
  test('збіг, пошук і підпис', () => {
    expect(skuMatch(paint, ' new-1 ')).toBe('current');
    expect(skuMatch(paint, 'old-1')).toBe('old');
    expect(skuMatch(paint, 'OLD')).toBeNull();
    expect(productMatchesQuery(paint, 'old')).toBe(true);
    expect(productMatchesQuery(lak, 'фарб')).toBe(false);
    expect(skuWithHistory(paint)).toBe('NEW-1 (раніше OLD-1)');
    expect(skuWithHistory(lak)).toBe('OLD-1X');
    // Поточний артикул має перевагу над попереднім іншого товару.
    expect(findBySku([{ ...paint, old_skus: ['X'] }, { ...lak, sku: 'Y', old_skus: [] }, { id: 'p3', sku: 'X', name: 'Ікс' }], 'x')?.id).toBe('p3');
    expect(findBySku([paint, lak], 'old-1')?.id).toBe('p1');
  });

  test('ручне введення на телефоні знаходить товар за старим артикулом', () => {
    const r = new MemoryReplica();
    void r.applyChanges([{ table: 'products', seq: 0, row: { ...paint, base_unit: 'шт', label: 'P0000001', is_active: true } }], 1, '2026-12-13T00:00:00Z');
    expect(r.findByText('old-1', 'w').product?.id).toBe('p1');
  });

  test('імпорт: колонка «Старий артикул» і повтори з нею', () => {
    const parsed = parseProductSheet([
      ['Новий артикул', 'Старий артикул', 'Назва'],
      ['A-2', 'A-1', 'Болт'],
      ['B-1', 'b-1', 'Гайка'],
      ['A-1', '', 'Дубль'],
    ]);
    expect(parsed.rows.map((r) => [r.sku, r.old_sku])).toEqual([['A-2', 'A-1'], ['B-1', undefined], ['A-1', undefined]]);
    expect(parsed.issues).toEqual([{ row: 4, message: 'Артикул A-1 уже є в рядку 2' }]);
  });
});
