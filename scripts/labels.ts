// Сторінка з QR-мітками для друку: комірки (за стелажами), стелажі, товари, упаковки.
// Без залежності від джерела даних: приймає вже вибрані рядки, повертає HTML.
import QRCode from 'qrcode';
import type { LabelItem } from '@wms/labels';

export interface LabelData {
  warehouse: { code: string; name: string };
  bins: Array<{ code: string; label: string; zone_code: string; zone_type: string; rack_code: string | null; is_active: boolean }>;
  racks: Array<{ code: string; label: string }>;
  products: Array<{ sku: string; name: string; label: string; is_active: boolean }>;
  packs: Array<{ sku: string; product_name: string; name: string; factor: number; base_unit: string; label: string; is_active: boolean }>;
}

/** Вміст QR — той самий формат, що й encodeQr у packages/core/src/labels.ts: префікс типу + мітка. */
const PREFIX = { bin: 'B', rack: 'R', product: 'P', pack: 'K' } as const;
type Kind = keyof typeof PREFIX;

const ZONE_NAMES: Record<string, string> = {
  receiving: 'Приймання',
  shipping: 'Відвантаження',
  defect: 'Брак',
  transit: 'В дорозі',
  storage: 'Зберігання',
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** «ABCD EFGH» — так мітку легше прочитати й ввести вручну (parseQr ігнорує пробіли). */
const spaced = (label: string) => `${label.slice(0, 4)} ${label.slice(4)}`;

async function tile(kind: Kind, label: string, title: string, subtitle: string): Promise<string> {
  const content = `${PREFIX[kind]}:${label}`;
  // Рівень корекції M: витримує подряпини й бруд на етикетці, а код лишається невеликим.
  const svg = await QRCode.toString(content, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  return `<div class="tile ${kind}" data-qr="${content}">
  <div class="qr">${svg}</div>
  <div class="text">
    <div class="title">${esc(title)}</div>
    <div class="sub">${esc(subtitle)}</div>
    <div class="code">${PREFIX[kind]}: ${spaced(label)}</div>
  </div>
</div>`;
}

async function section(title: string, tiles: Promise<string>[]): Promise<string> {
  if (tiles.length === 0) return '';
  return `<section><h2>${esc(title)}</h2><div class="grid">${(await Promise.all(tiles)).join('\n')}</div></section>`;
}

const byCode = (a: { code: string }, b: { code: string }) => a.code.localeCompare(b.code, 'uk', { numeric: true });
const SERVICE_ORDER = ['receiving', 'shipping', 'defect', 'transit'];

/**
 * Активні комірки в порядку друку: службові (приймання, відвантаження, брак, транзит), далі
 * за стелажами. Той самий порядок, що на HTML-сторінці, щоб аркуші розкладалися по стелажах.
 */
function orderedBins(data: LabelData) {
  const active = data.bins.filter((b) => b.is_active).sort(byCode);
  const service = active
    .filter((b) => b.zone_type !== 'storage')
    .sort((a, b) => SERVICE_ORDER.indexOf(a.zone_type) - SERVICE_ORDER.indexOf(b.zone_type) || byCode(a, b));
  const storage = active
    .filter((b) => b.zone_type === 'storage')
    .sort((a, b) => (a.rack_code ?? `~${a.zone_code}`).localeCompare(b.rack_code ?? `~${b.zone_code}`, 'uk', { numeric: true }) || byCode(a, b));
  return { service, storage };
}

/** Рядки з бази → етикетки для PDF: комірки, стелажі, товари, упаковки (лише активні). */
export function labelItems(data: LabelData): LabelItem[] {
  const wh = data.warehouse.code;
  const { service, storage } = orderedBins(data);
  return [
    ...service.map((b): LabelItem => ({ kind: 'bin', label: b.label, warehouseCode: wh, code: b.code, note: ZONE_NAMES[b.zone_type] })),
    ...storage.map((b): LabelItem => ({ kind: 'bin', label: b.label, warehouseCode: wh, code: b.code })),
    ...[...data.racks].sort(byCode).map((r): LabelItem => ({ kind: 'rack', label: r.label, warehouseCode: wh, code: r.code })),
    ...data.products
      .filter((p) => p.is_active)
      .sort((a, b) => a.sku.localeCompare(b.sku))
      .map((p): LabelItem => ({ kind: 'product', label: p.label, sku: p.sku, name: p.name })),
    ...data.packs
      .filter((p) => p.is_active)
      .sort((a, b) => a.sku.localeCompare(b.sku))
      .map((p): LabelItem => ({
        kind: 'pack',
        label: p.label,
        sku: p.sku,
        name: p.product_name,
        packName: p.name,
        factor: p.factor,
        baseUnit: p.base_unit,
      })),
  ];
}

export async function renderLabelsPage(data: LabelData, opts: { note?: string } = {}): Promise<string> {
  const { service, storage } = orderedBins(data);
  const rackGroups = new Map<string, typeof storage>();
  for (const b of storage) {
    const key = b.rack_code ?? `Зона ${b.zone_code}`;
    rackGroups.set(key, [...(rackGroups.get(key) ?? []), b]);
  }

  const parts: string[] = [];
  parts.push(
    await section(
      'Службові комірки',
      service.map((b) => tile('bin', b.label, b.code, ZONE_NAMES[b.zone_type] ?? b.zone_type)),
    ),
  );
  for (const [rack, bins] of [...rackGroups].sort(([a], [b]) => a.localeCompare(b, 'uk', { numeric: true }))) {
    parts.push(await section(`Комірки стелажа ${rack}`, bins.map((b) => tile('bin', b.label, b.code, `Зона ${b.zone_code}`))));
  }
  parts.push(
    await section(
      'Стелажі (не для сканування товару — лише щоб знайти стелаж)',
      [...data.racks].sort(byCode).map((r) => tile('rack', r.label, r.code, 'Стелаж')),
    ),
  );
  parts.push(
    await section(
      'Товари (поштучно)',
      data.products
        .filter((p) => p.is_active)
        .sort((a, b) => a.sku.localeCompare(b.sku))
        .map((p) => tile('product', p.label, p.sku, p.name)),
    ),
  );
  parts.push(
    await section(
      'Упаковки (скан дає кількість за коефіцієнтом)',
      data.packs
        .filter((p) => p.is_active)
        .sort((a, b) => a.sku.localeCompare(b.sku))
        .map((p) => tile('pack', p.label, `${p.sku} · ${p.name} ×${p.factor}`, `${p.product_name}, ${p.factor} ${p.base_unit}`)),
    ),
  );

  return `<!DOCTYPE html>
<html lang="uk">
<head>
<meta charset="utf-8">
<title>Мітки ${esc(data.warehouse.code)}</title>
<style>
  @page { size: A4; margin: 10mm; }
  * { box-sizing: border-box; }
  body { font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; color: #111; margin: 0; padding: 12px; }
  header { margin-bottom: 8px; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  .note { font-size: 12px; color: #555; margin: 0; }
  .warn { color: #B91C1C; font-weight: 600; }
  h2 { font-size: 14px; margin: 14px 0 6px; break-after: avoid; }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4mm; }
  .tile { display: flex; gap: 3mm; align-items: center; border: 1px dashed #999; padding: 2.5mm; break-inside: avoid; min-height: 30mm; }
  .qr { width: 26mm; height: 26mm; flex: none; }
  .qr svg { width: 100%; height: 100%; display: block; }
  .text { min-width: 0; }
  .title { font-size: 15px; font-weight: 800; overflow-wrap: anywhere; }
  .sub { font-size: 11px; color: #333; overflow-wrap: anywhere; }
  .code { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 11px; margin-top: 2px; letter-spacing: 0.04em; }
  .bin .title { font-size: 19px; }
  @media print { .no-print { display: none; } body { padding: 0; } }
</style>
</head>
<body>
<header>
  <h1>Мітки складу ${esc(data.warehouse.code)} · ${esc(data.warehouse.name)}</h1>
  <p class="note">Друкувати в масштабі 100 %. Під QR — код для ручного введення.</p>
  ${opts.note ? `<p class="note warn">${esc(opts.note)}</p>` : ''}
</header>
${parts.join('\n')}
</body>
</html>
`;
}
