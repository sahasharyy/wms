import { describe, expect, test } from 'vitest';
import { ImportFormatError, parseFactor, parseProductSheet } from '../src';

describe('parseProductSheet', () => {
  test('header synonyms, numeric SKUs, several packs, blank rows skipped', () => {
    const parsed = parseProductSheet([
      [],
      ['  Артикул ', 'Найменування', 'Од.', 'Код BAS', 'Упаковка', 'Кількість в упаковці', 'Упаковка 2', 'Кількість в упаковці 2', 'Ціна'],
      [1001, 'Болт М8', 'шт', 'b-1', 'Коробка', 100, 'Ящик', '1000 шт'],
      ['', '', '', '', '', '', '', ''],
      ['NUT-8', 'Гайка  М8', '', '', '', '', '', ''],
    ]);
    expect(parsed.issues).toEqual([]);
    expect(parsed.ignored).toEqual(['Ціна']);
    expect(parsed.rows).toEqual([
      { row: 3, sku: '1001', name: 'Болт М8', base_unit: 'шт', external_id: 'b-1', packs: [{ name: 'Коробка', factor: 100 }, { name: 'Ящик', factor: 1000 }] },
      { row: 5, sku: 'NUT-8', name: 'Гайка М8', packs: [] },
    ]);
  });

  test('row problems are reported with Excel row numbers, parsing continues', () => {
    const parsed = parseProductSheet([
      ['SKU', 'Назва', 'Упаковка', 'Коефіцієнт'],
      ['A', 'Перший', 'Коробка', '12,5'],
      ['', 'Без артикула'],
      ['a', 'Дубль', '', 6],
    ]);
    expect(parsed.issues).toEqual([
      { row: 2, message: 'Упаковка «Коробка»: кількість має бути цілим числом більше нуля' },
      { row: 3, message: 'Порожній артикул' },
      { row: 4, message: 'Артикул a уже є в рядку 2' },
      { row: 4, message: 'Кількість в упаковці без назви упаковки' },
    ]);
    expect(parsed.rows).toHaveLength(3);
  });

  test('file-level problems throw a readable error', () => {
    expect(() => parseProductSheet([])).toThrow(ImportFormatError);
    expect(() => parseProductSheet([['Назва'], ['x']])).toThrow(/Артикул/);
    expect(() => parseProductSheet([['Артикул', 'Назва', 'Упаковка'], ['a', 'b', 'c']])).toThrow(/Кількість в упаковці/);
    expect(() => parseProductSheet([['Артикул', 'Назва']])).toThrow(/немає рядків/);
  });

  test('parseFactor accepts only positive integers', () => {
    expect([12, '12', ' 12 шт ', 12.0].map(parseFactor)).toEqual([12, 12, 12, 12]);
    expect([0, -1, 1.5, '12,5', 'багато', '', null].map(parseFactor)).toEqual([null, null, null, null, null, null, null]);
  });
});
