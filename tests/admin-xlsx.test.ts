import { describe, expect, test } from 'vitest';
import { readSheet } from 'read-excel-file/node';
import { parseProductSheet } from '@wms/core';
import { buildXlsx, catalogRows, columnName } from '../apps/admin/src/lib/xlsx';

describe('admin xlsx writer', () => {
  test('column names', () => {
    expect([0, 25, 26, 27, 701, 702].map(columnName)).toEqual(['A', 'Z', 'AA', 'AB', 'ZZ', 'AAA']);
  });

  test('catalog export reads back through the same import parser', async () => {
    const products = [
      { sku: '1001', name: 'Болт <М8> & "гайка"', base_unit: 'шт', external_id: 'b-1', packs: [{ name: 'Коробка', factor: 100 }, { name: 'Ящик', factor: 1000 }] },
      { sku: 'NUT-8', name: '  Гайка  ', base_unit: 'шт', external_id: null, packs: [] },
    ];
    const bytes = buildXlsx(catalogRows(products), { sheetName: 'Товари', widths: [14, 40] });
    const parsed = parseProductSheet(await readSheet(Buffer.from(bytes)));
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows).toEqual([
      { row: 2, sku: '1001', name: 'Болт <М8> & "гайка"', base_unit: 'шт', external_id: 'b-1', packs: [{ name: 'Коробка', factor: 100 }, { name: 'Ящик', factor: 1000 }] },
      { row: 3, sku: 'NUT-8', name: 'Гайка', base_unit: 'шт', packs: [] },
    ]);
  });
});
