// Друк QR-етикеток складу: PDF під аркуші самоклейок A4 або HTML-сторінка для перегляду.
//
//   node scripts/print-labels.ts                          # PDF 3×8 (70×37 мм) з живого проєкту Supabase
//   node scripts/print-labels.ts --sheet a4-4x10 --skip 7 # інший аркуш, перші 7 місць уже використані
//   node scripts/print-labels.ts --outline                # з рамками — пробний друк на звичайному папері
//   node scripts/print-labels.ts --format html            # HTML-сторінка (як раніше)
//   node scripts/print-labels.ts --local                  # попередній перегляд на seed у PGlite
//
// Аркуші: a4-3x8 (70×37), a4-4x10 (52,5×29,7), a4-5x13 (38,1×21,2 — лише товари й упаковки, QR 18 мм).
// --offset-x/--offset-y (мм) зсувають друк, якщо принтер кладе його повз етикетки.
// Змінні для живого проєкту: SUPABASE_URL, SUPABASE_SECRET_KEY (service role / secret key — лише локально,
// ніколи в застосунок). Опції: --warehouse K1 (за замовчуванням), --out out/labels-K1.pdf.
// Потрібен Node 24 (запуск .ts без збирання).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { SHEETS, renderLabelsPdf, type SheetId } from '@wms/labels';
import { labelItems, renderLabelsPage, type LabelData } from './labels.ts';

const ROOT = join(import.meta.dirname, '..');

const { values: args } = parseArgs({
  options: {
    local: { type: 'boolean', default: false },
    warehouse: { type: 'string', default: 'K1' },
    out: { type: 'string' },
    format: { type: 'string', default: 'pdf' },
    sheet: { type: 'string', default: 'a4-3x8' },
    skip: { type: 'string', default: '0' },
    outline: { type: 'boolean', default: false },
    'offset-x': { type: 'string', default: '0' },
    'offset-y': { type: 'string', default: '0' },
  },
});
const code = args.warehouse!.toUpperCase();
const format = args.format!;
if (format !== 'pdf' && format !== 'html') throw new Error('--format: pdf або html');
if (!(args.sheet! in SHEETS)) throw new Error(`--sheet: один з ${Object.keys(SHEETS).join(', ')}`);
const sheet = args.sheet as SheetId;
const num = (name: string, v: string) => {
  const n = Number(v.replace(',', '.'));
  if (!Number.isFinite(n)) throw new Error(`--${name}: потрібне число, отримано «${v}»`);
  return n;
};
const out = resolve(args.out ?? join(ROOT, 'out', `labels-${code}${format === 'pdf' ? `-${sheet}.pdf` : '.html'}`));

async function fromLocalSeed(): Promise<LabelData> {
  const { createDb } = await import('../tests/db/harness.ts');
  const db = await createDb();
  await db.exec(readFileSync(join(ROOT, 'supabase', 'seed.sql'), 'utf8'));
  const q = async <T>(sql: string): Promise<T[]> => (await db.query<T>(sql, [code])).rows;
  const wh = await q<{ id: string; code: string; name: string }>('select id, code, name from warehouses where code = $1');
  if (!wh[0]) throw new Error(`Склад ${code} не знайдено в seed`);
  return {
    warehouse: wh[0],
    bins: await q(`select b.code, b.label, b.is_active, z.code as zone_code, z.type::text as zone_type, r.code as rack_code
                   from bins b join zones z on z.id = b.zone_id left join racks r on r.id = b.rack_id
                   join warehouses w on w.id = b.warehouse_id where w.code = $1`),
    racks: await q(`select r.code, r.label from racks r join warehouses w on w.id = r.warehouse_id
                    where w.code = $1 and r.deleted_at is null`),
    products: await q(`select sku, name, label, is_active from products where $1::text is not null`),
    packs: await q(`select p.sku, p.name as product_name, p.base_unit, u.name, u.factor, u.label, u.is_active
                    from pack_units u join products p on p.id = u.product_id where $1::text is not null`),
  };
}

async function fromSupabase(): Promise<LabelData> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) throw new Error('Задайте SUPABASE_URL і SUPABASE_SECRET_KEY або запустіть з --local');
  const { createClient } = await import('@supabase/supabase-js');
  // Без згенерованих типів схеми: рядки типізуються вручну нижче.
  const sb = createClient<any>(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const must = <T>(r: { data: T | null; error: { message: string } | null }, what: string): NonNullable<T> => {
    if (r.error || r.data === null || r.data === undefined) throw new Error(`${what}: ${r.error?.message ?? 'немає даних'}`);
    return r.data as NonNullable<T>;
  };

  const wh = must(await sb.from('warehouses').select('id, code, name').eq('code', code).maybeSingle<{ id: string; code: string; name: string }>(), 'склад');
  const bins = must(
    await sb.from('bins').select('code, label, is_active, zones(code, type), racks(code)').eq('warehouse_id', wh.id),
    'комірки',
  );
  const racks = must(await sb.from('racks').select('code, label').eq('warehouse_id', wh.id).is('deleted_at', null), 'стелажі');
  const products = must(await sb.from('products').select('sku, name, label, is_active'), 'товари');
  const packs = must(await sb.from('pack_units').select('name, factor, label, is_active, products(sku, name, base_unit)'), 'упаковки');

  // Вкладені вибірки PostgREST для зв'язку many-to-one повертають об'єкт; типи без згенерованої схеми — any.
  return {
    warehouse: wh,
    bins: bins.map((b: any) => ({
      code: b.code,
      label: b.label,
      is_active: b.is_active,
      zone_code: b.zones.code,
      zone_type: b.zones.type,
      rack_code: b.racks?.code ?? null,
    })),
    racks,
    products,
    packs: packs.map((u: any) => ({
      sku: u.products.sku,
      product_name: u.products.name,
      base_unit: u.products.base_unit,
      name: u.name,
      factor: u.factor,
      label: u.label,
      is_active: u.is_active,
    })),
  };
}

const data = args.local ? await fromLocalSeed() : await fromSupabase();
const LOCAL_NOTE = 'Попередній перегляд на локальному seed: мітки випадкові й НЕ збігаються з живою базою. Для складу друкуйте без --local.';
mkdirSync(dirname(out), { recursive: true });

if (format === 'html') {
  writeFileSync(out, await renderLabelsPage(data, { note: args.local ? LOCAL_NOTE : undefined }));
} else {
  const fontDir = join(ROOT, 'node_modules', 'dejavu-fonts-ttf', 'ttf');
  const fonts = {
    regular: readFileSync(join(fontDir, 'DejaVuSansCondensed.ttf')),
    bold: readFileSync(join(fontDir, 'DejaVuSansCondensed-Bold.ttf')),
  };
  let items = labelItems(data);
  if (sheet === 'a4-5x13') {
    // QR 18 мм на 38×21: замало для комірок на висоті, тож на дрібний аркуш ідуть лише товари й упаковки.
    items = items.filter((i) => i.kind === 'product' || i.kind === 'pack');
    console.warn('a4-5x13: друкую лише товари й упаковки; комірки й стелажі — на a4-3x8 або a4-4x10.');
  }
  const pdf = await renderLabelsPdf(items, fonts, {
    sheet,
    skip: num('skip', args.skip!),
    outline: args.outline,
    offsetX: num('offset-x', args['offset-x']!),
    offsetY: num('offset-y', args['offset-y']!),
    title: `Етикетки ${data.warehouse.code}${args.local ? ' (локальний seed)' : ''}`,
  });
  writeFileSync(out, pdf);
  if (args.local) console.warn(LOCAL_NOTE);
}
console.log(`${out}: ${data.bins.filter((b) => b.is_active).length} комірок, ${data.products.length} товарів, ${data.packs.length} упаковок`);
