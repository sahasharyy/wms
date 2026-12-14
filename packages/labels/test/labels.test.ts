import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import jsQR from 'jsqr';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, test } from 'vitest';
import { encodeQr, generateLabel, parseQr } from '@wms/core';
import {
  MIN_QR_MM,
  RECOMMENDED_BIN_QR_MM,
  SHEETS,
  labelGeometry,
  qrCaption,
  labelSlot,
  qrContent,
  qrMatrix,
  renderLabelsPdf,
  type LabelItem,
} from '@wms/labels';

const FONT_DIR = join(import.meta.dirname, '..', '..', '..', 'node_modules', 'dejavu-fonts-ttf', 'ttf');
const fonts = {
  regular: readFileSync(join(FONT_DIR, 'DejaVuSansCondensed.ttf')),
  bold: readFileSync(join(FONT_DIR, 'DejaVuSansCondensed-Bold.ttf')),
};

const items: LabelItem[] = [
  { kind: 'bin', label: '7KQ2M9XA', warehouseCode: 'K1', code: 'A-03-2-4' },
  { kind: 'rack', label: '3F8N1C0D', warehouseCode: 'K1', code: 'A-03' },
  { kind: 'product', label: '9TQW4H2B', sku: 'BLT-M8x40', name: 'Болт М8×40 DIN 933 оцинкований, клас міцності 8.8' },
  { kind: 'pack', label: '5D0Y7R3M', sku: 'BLT-M8x40', name: 'Болт М8×40 DIN 933', packName: 'Коробка', factor: 100, baseUnit: 'шт' },
];

/** Растеризує матрицю (з рамкою) і віддає jsQR — як камера, тільки без шуму. */
function decode(matrix: boolean[][], quiet = 2, px = 4): string | null {
  const n = matrix.length + 2 * quiet;
  const side = n * px;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let r = 0; r < matrix.length; r++)
    for (let c = 0; c < matrix.length; c++)
      if (matrix[r]![c])
        for (let y = 0; y < px; y++)
          for (let x = 0; x < px; x++) {
            const i = (((r + quiet) * px + y) * side + (c + quiet) * px + x) * 4;
            data[i] = data[i + 1] = data[i + 2] = 0;
          }
  return jsQR(data, side, side)?.data ?? null;
}

describe('QR content', () => {
  test('same format as encodeQr in the core, for every kind', () => {
    const kinds = { bin: 'bin', rack: 'rack', product: 'product', pack: 'pack' } as const;
    for (const item of items) if (item.kind !== 'unit') expect(qrContent(item)).toBe(encodeQr(kinds[item.kind], item.label));
    expect(() => qrContent({ ...items[0]!, label: 'IIIIIIII' } as LabelItem)).toThrow();
  });

  test('унікальна наклейка: QR розбирається ядром у мітку товару й мітку наклейки, і читається з матриці', () => {
    const item: LabelItem = { kind: 'unit', label: generateLabel(), productLabel: generateLabel(), sku: 'BX', name: 'Цвяхи', unitKind: 'box' };
    const content = qrContent(item);
    expect(parseQr(content)).toEqual({ kind: 'unit', product: item.productLabel, label: item.label });
    expect(decode(qrMatrix(content))).toBe(content);
  });

  test('the drawn matrix decodes back to the content (2-module quiet zone)', () => {
    for (let i = 0; i < 20; i++) {
      const content = `${'BRPK'[i % 4]}:${generateLabel()}`;
      expect(decode(qrMatrix(content))).toBe(content);
    }
  });
});

describe('sheet geometry', () => {
  test.each(Object.values(SHEETS))('$title: every label inside A4, QR ≥ 15 mm', (sheet) => {
    const last = labelSlot(sheet, sheet.cols * sheet.rows - 1);
    expect(last.page).toBe(0);
    expect(last.x + sheet.labelW).toBeLessThanOrEqual(210 + 1e-9);
    expect(last.y + sheet.labelH).toBeLessThanOrEqual(297 + 1e-9);
    const g = labelGeometry(sheet);
    expect(g.qrMm).toBeGreaterThanOrEqual(MIN_QR_MM);
    expect(g.skuQrMm).toBeGreaterThanOrEqual(MIN_QR_MM);
    expect(g.captionMm).toBeGreaterThanOrEqual(2);
    expect(g.skuQrMm + g.captionMm).toBeCloseTo(g.qrMm);
    expect(g.textW).toBeGreaterThan(10);
  });

  test('артикул під QR — лише на товарних етикетках', () => {
    expect(qrCaption({ kind: 'product', label: 'ABCDEFGH', sku: 'SKU-1', name: 'x' })).toBe('SKU-1');
    expect(qrCaption({ kind: 'unit', label: 'ABCDEFGH', productLabel: 'ABCDEFGJ', sku: 'SKU-2', name: 'x', unitKind: 'piece' })).toBe('SKU-2');
    expect(qrCaption({ kind: 'bin', label: 'ABCDEFGH', warehouseCode: 'K1', code: 'A-01' })).toBeNull();
  });

  test('3×8 gives the recommended bin QR size', () => {
    expect(labelGeometry(SHEETS['a4-3x8']).qrMm).toBeGreaterThanOrEqual(RECOMMENDED_BIN_QR_MM);
  });

  test('skip moves the first label and spills to the next page', () => {
    const s = SHEETS['a4-3x8'];
    expect(labelSlot(s, 0)).toEqual({ page: 0, x: 0, y: 0.5 });
    expect(labelSlot(s, 4)).toEqual({ page: 0, x: 70, y: 37.5 });
    expect(labelSlot(s, 24).page).toBe(1);
  });
});

describe('renderLabelsPdf', () => {
  test.each(Object.keys(SHEETS) as Array<keyof typeof SHEETS>)('%s: pages, Cyrillic, small file', async (sheet) => {
    const many = Array.from({ length: 30 }, (_, i) => items[i % items.length]!);
    const bytes = await renderLabelsPdf(many, fonts, { sheet, skip: 20, outline: true });
    const doc = await PDFDocument.load(bytes);
    const perPage = SHEETS[sheet].cols * SHEETS[sheet].rows;
    expect(doc.getPageCount()).toBe(Math.ceil((30 + 20) / perPage));
    const [w, h] = [doc.getPage(0).getWidth(), doc.getPage(0).getHeight()];
    expect([Math.round((w * 25.4) / 72), Math.round((h * 25.4) / 72)]).toEqual([210, 297]);
    // Шрифт вбудовано підмножиною: файл — десятки кілобайт, а не 700 КБ.
    expect(bytes.length).toBeLessThan(150_000);
  });

  test('empty list gives one blank page instead of a broken file', async () => {
    const doc = await PDFDocument.load(await renderLabelsPdf([], fonts, { sheet: 'a4-3x8' }));
    expect(doc.getPageCount()).toBe(1);
  });
});
