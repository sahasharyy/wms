import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { encodeQr, parseQr } from '@wms/core';
import { renderLabelsPage } from '../scripts/labels';
import { createDb } from './db/harness';

test('labels page encodes every active seed label exactly as the scanner expects', async () => {
  const db = await createDb();
  await db.exec(readFileSync(join(import.meta.dirname, '..', 'supabase', 'seed.sql'), 'utf8'));
  const bins = (
    await db.query<{ code: string; label: string; zone_code: string; zone_type: string; rack_code: string | null; is_active: boolean }>(
      `select b.code, b.label, b.is_active, z.code as zone_code, z.type::text as zone_type, r.code as rack_code
       from bins b join zones z on z.id = b.zone_id left join racks r on r.id = b.rack_id`,
    )
  ).rows;
  const racks = (await db.query<{ code: string; label: string }>('select code, label from racks')).rows;
  const products = (await db.query<{ sku: string; name: string; label: string; is_active: boolean }>('select sku, name, label, is_active from products')).rows;
  const packs = (
    await db.query<any>(
      `select p.sku, p.name as product_name, p.base_unit, u.name, u.factor, u.label, u.is_active
       from pack_units u join products p on p.id = u.product_id`,
    )
  ).rows;

  const html = await renderLabelsPage({ warehouse: { code: 'K1', name: 'Склад Київ' }, bins, racks, products, packs });
  const qr = [...html.matchAll(/data-qr="([^"]+)"/g)].map((m) => m[1]!);

  const expected = [
    ...bins.map((b) => encodeQr('bin', b.label)),
    ...racks.map((r) => encodeQr('rack', r.label)),
    ...products.map((p) => encodeQr('product', p.label)),
    ...packs.map((p: any) => encodeQr('pack', p.label)),
  ];
  expect(qr.sort()).toEqual(expected.sort());
  for (const c of qr) expect(parseQr(c).kind).not.toBe('unknown');
  expect(html).toContain('RCV');
  expect(html).toContain('Болт М8×40');
});

describe('labelItems (PDF)', () => {
  test('same order as the HTML page, service bins named, pack quantity kept first', async () => {
    const { labelItems } = await import('../scripts/labels.ts');
    const { labelText } = await import('@wms/labels');
    const data = {
      warehouse: { code: 'K1', name: 'Склад' },
      bins: [
        { code: 'A-02-1-1', label: '00000001', zone_code: 'A', zone_type: 'storage', rack_code: 'A-02', is_active: true },
        { code: 'A-01-1-2', label: '00000002', zone_code: 'A', zone_type: 'storage', rack_code: 'A-01', is_active: true },
        { code: 'SHP', label: '00000003', zone_code: 'S', zone_type: 'shipping', rack_code: null, is_active: true },
        { code: 'RCV', label: '00000004', zone_code: 'R', zone_type: 'receiving', rack_code: null, is_active: true },
        { code: 'OLD', label: '00000005', zone_code: 'A', zone_type: 'storage', rack_code: 'A-01', is_active: false },
      ],
      racks: [{ code: 'A-01', label: '00000006' }],
      products: [{ sku: 'X', name: 'Ікс', label: '00000007', is_active: true }],
      packs: [{ sku: 'X', product_name: 'Ікс', name: 'Коробка', factor: 12, base_unit: 'шт', label: '00000008', is_active: true }],
    };
    const items = labelItems(data);
    expect(items.map((i) => ('code' in i ? i.code : i.sku))).toEqual(['RCV', 'SHP', 'A-01-1-2', 'A-02-1-1', 'A-01', 'X', 'X']);
    expect(labelText(items[0]!).subtitle).toBe('Приймання');
    expect(labelText(items[6]!).subtitle).toBe('Коробка 12 шт · Ікс');
  });
});
