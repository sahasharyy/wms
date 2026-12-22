// Етикетки з QR у PDF під аркуші самоклейок A4 (ТЗ: «Маркування і QR-коди»).
// Без платформних залежностей: шрифти передає той, хто викликає (Node читає файл, браузер — fetch).
// Один файл і лише пакетні імпорти — щоб скрипти запускались напряму в Node 24 без збирання.
import { PDFDocument, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import QRCode from 'qrcode';

const MM = 72 / 25.4;
const A4 = { w: 210, h: 297 };
/** ТЗ: мінімальний розмір QR на етикетці — 15×15 мм; для комірок рекомендовано 25×25 мм. */
export const MIN_QR_MM = 15;
export const RECOMMENDED_BIN_QR_MM = 25;
/** Рамка QR (quiet zone) у модулях: стандарт вимагає 4, на практиці камери читають і з 2. */
const QUIET_MODULES = 2;

export interface SheetLayout {
  id: SheetId;
  title: string;
  cols: number;
  rows: number;
  /** Розміри етикетки й поля аркуша, мм. */
  labelW: number;
  labelH: number;
  marginLeft: number;
  marginTop: number;
  gapX: number;
  gapY: number;
  /** Внутрішній відступ вмісту від краю етикетки, мм. */
  padding: number;
}

export type SheetId = 'a4-3x8' | 'a4-4x10' | 'a4-5x13';

export const SHEETS: Record<SheetId, SheetLayout> = {
  'a4-3x8': { id: 'a4-3x8', title: 'A4, 3×8 (70×37 мм)', cols: 3, rows: 8, labelW: 70, labelH: 37, marginLeft: 0, marginTop: 0.5, gapX: 0, gapY: 0, padding: 3 },
  'a4-4x10': { id: 'a4-4x10', title: 'A4, 4×10 (52,5×29,7 мм)', cols: 4, rows: 10, labelW: 52.5, labelH: 29.7, marginLeft: 0, marginTop: 0, gapX: 0, gapY: 0, padding: 2.5 },
  'a4-5x13': { id: 'a4-5x13', title: 'A4, 5×13 (38,1×21,2 мм)', cols: 5, rows: 13, labelW: 38.1, labelH: 21.2, marginLeft: 4.7, marginTop: 10.7, gapX: 2.5, gapY: 0, padding: 1.5 },
};

export type LabelItem =
  | { kind: 'bin'; label: string; warehouseCode: string; code: string; /** Напр. «Приймання» для службових комірок. */ note?: string }
  | { kind: 'rack'; label: string; warehouseCode: string; code: string }
  | { kind: 'product'; label: string; sku: string; name: string }
  | { kind: 'pack'; label: string; sku: string; name: string; packName: string; factor: number; baseUnit: string }
  /** Унікальна наклейка на штуку чи коробку: у QR — мітка товару й мітка наклейки. */
  | { kind: 'unit'; label: string; productLabel: string; sku: string; name: string; unitKind: 'piece' | 'box' };

export interface LabelFonts {
  regular: Uint8Array;
  bold: Uint8Array;
}

export interface LabelsPdfOptions {
  sheet: SheetId;
  /** Скільки етикеток пропустити на першому аркуші (частково використаний аркуш). */
  skip?: number;
  /** Зсув друку для калібрування принтера, мм (додатний x — праворуч, y — вниз). */
  offsetX?: number;
  offsetY?: number;
  /** Тонка рамка по краю етикетки — для пробного друку на звичайному папері. */
  outline?: boolean;
  title?: string;
}

const PREFIX = { bin: 'B', rack: 'R', product: 'P', pack: 'K', unit: 'U' } as const;
const LABEL_RE = /^[0-9A-HJKMNP-TV-Z]{8}$/;

/** Вміст QR — той самий формат, що й encodeQr у packages/core/src/labels.ts. */
export function qrContent(item: LabelItem): string {
  if (!LABEL_RE.test(item.label)) throw new Error(`Invalid label: ${item.label}`);
  if (item.kind === 'unit') {
    if (!LABEL_RE.test(item.productLabel)) throw new Error(`Invalid label: ${item.productLabel}`);
    return `U:${item.productLabel}/${item.label}`;
  }
  return `${PREFIX[item.kind]}:${item.label}`;
}

/** Людиночитний текст етикетки (ТЗ, таблиця форматів). */
export function labelText(item: LabelItem): { title: string; subtitle: string } {
  switch (item.kind) {
    case 'bin':
    case 'rack':
      // Код місця збігається з кодом складу, коли весь склад — одне місце.
      return { title: item.code === item.warehouseCode ? item.code : `${item.warehouseCode} · ${item.code}`, subtitle: item.kind === 'rack' ? 'Стелаж' : (item.note ?? '') };
    case 'product':
      return { title: item.sku, subtitle: item.name };
    case 'pack':
      // Кількість в упаковці — першою: якщо назва товару не влізе, обрізається вона, а не коефіцієнт.
      return { title: item.sku, subtitle: `${item.packName} ${item.factor} ${item.baseUnit} · ${item.name}` };
    case 'unit':
      return { title: item.sku, subtitle: `${item.unitKind === 'box' ? 'Коробка' : 'Штука'} · ${item.name}` };
  }
}

/** «ABCD EFGH» — для ручного введення, коли QR не читається. */
export const spacedLabel = (label: string) => `${label.slice(0, 4)} ${label.slice(4)}`;

/** Матриця модулів QR (true — темний), рівень корекції M. */
export function qrMatrix(content: string): boolean[][] {
  const qr = QRCode.create(content, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => qr.modules.get(r, c) === 1));
}

export interface LabelGeometry {
  /** Сторона QR разом із рамкою, мм (комірки й стелажі — без підпису під QR). */
  qrMm: number;
  /** QR товарних етикеток: менший на висоту підпису з артикулом під ним, але не менший за MIN_QR_MM. */
  skuQrMm: number;
  /** Висота рядка з артикулом під QR, мм. */
  captionMm: number;
  textX: number;
  textW: number;
}

/** Найбільша висота підпису під QR, мм (≈ кегль 6 pt). */
const MAX_CAPTION_MM = 3;

/**
 * QR займає висоту етикетки мінус відступи (не більше 30 мм); решта ширини — текст.
 * На товарних етикетках під QR дрібно друкується артикул — коли текст праворуч закрито чи обрізано.
 */
export function labelGeometry(sheet: SheetLayout): LabelGeometry {
  const qrMm = Math.min(sheet.labelH - 2 * sheet.padding, 30);
  if (qrMm < MIN_QR_MM) throw new Error(`${sheet.title}: QR ${qrMm.toFixed(1)} мм менший за мінімум ${MIN_QR_MM} мм`);
  const captionMm = Math.min(MAX_CAPTION_MM, qrMm - MIN_QR_MM);
  const textX = sheet.padding + qrMm + sheet.padding;
  return { qrMm, skuQrMm: qrMm - captionMm, captionMm, textX, textW: sheet.labelW - textX - sheet.padding };
}

/** Артикул для підпису під QR; у комірок і стелажів підпису немає. */
export function qrCaption(item: LabelItem): string | null {
  return item.kind === 'product' || item.kind === 'pack' || item.kind === 'unit' ? item.sku : null;
}

/** Позиція етикетки № i (з урахуванням skip) на аркуші: сторінка і лівий верхній кут, мм. */
export function labelSlot(sheet: SheetLayout, i: number): { page: number; x: number; y: number } {
  const perPage = sheet.cols * sheet.rows;
  const page = Math.floor(i / perPage);
  const k = i % perPage;
  const row = Math.floor(k / sheet.cols);
  const col = k % sheet.cols;
  return { page, x: sheet.marginLeft + col * (sheet.labelW + sheet.gapX), y: sheet.marginTop + row * (sheet.labelH + sheet.gapY) };
}

/** Найбільший кегль від max до min, з яким текст влазить у ширину; інакше min з обрізанням «…». */
function fit(font: PDFFont, text: string, widthPt: number, max: number, min: number): { text: string; size: number } {
  for (let size = max; size >= min; size -= 0.5) {
    if (font.widthOfTextAtSize(text, size) <= widthPt) return { text, size };
  }
  let t = text;
  while (t.length > 1 && font.widthOfTextAtSize(`${t}…`, min) > widthPt) t = t.slice(0, -1);
  return { text: t === text ? t : `${t}…`, size: min };
}

/** Розбиває текст на рядки за шириною (за словами; задовге слово ріжеться). */
function wrap(font: PDFFont, text: string, size: number, widthPt: number, maxLines: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= widthPt) line = candidate;
      else {
        if (line) lines.push(line);
        line = word;
      }
    }
    if (line) lines.push(line);
  }
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = fit(font, `${kept[maxLines - 1]} ${lines.slice(maxLines).join(' ')}`, widthPt, size, size).text;
  return kept;
}

function drawQr(page: PDFPage, content: string, x: number, yTop: number, sizeMm: number): void {
  const m = qrMatrix(content);
  const n = m.length + 2 * QUIET_MODULES;
  const cell = (sizeMm * MM) / n;
  const top = yTop;
  for (let r = 0; r < m.length; r++) {
    // Суміжні темні модулі рядка — один прямокутник: менше операторів у PDF і без швів між модулями.
    for (let c = 0; c < m.length; ) {
      if (!m[r]![c]) {
        c++;
        continue;
      }
      let run = 1;
      while (c + run < m.length && m[r]![c + run]) run++;
      page.drawRectangle({
        x: x + (c + QUIET_MODULES) * cell,
        y: top - (r + QUIET_MODULES + 1) * cell,
        width: run * cell,
        height: cell,
        color: rgb(0, 0, 0),
      });
      c += run;
    }
  }
}

export async function renderLabelsPdf(items: LabelItem[], fonts: LabelFonts, opts: LabelsPdfOptions): Promise<Uint8Array> {
  const sheet = SHEETS[opts.sheet];
  const geo = labelGeometry(sheet);
  const skip = Math.max(0, Math.floor(opts.skip ?? 0));
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  pdf.setTitle(opts.title ?? 'Етикетки WMS');
  pdf.setCreator('WMS');
  const regular = await pdf.embedFont(fonts.regular, { subset: true });
  const bold = await pdf.embedFont(fonts.bold, { subset: true });
  const pages: PDFPage[] = [];
  const pageH = A4.h * MM;
  const dx = opts.offsetX ?? 0;
  const dy = opts.offsetY ?? 0;

  items.forEach((item, idx) => {
    const slot = labelSlot(sheet, idx + skip);
    while (pages.length <= slot.page) pages.push(pdf.addPage([A4.w * MM, pageH]));
    const page = pages[slot.page]!;
    const x0 = (slot.x + dx) * MM;
    const yTop = pageH - (slot.y + dy) * MM;
    const h = sheet.labelH * MM;

    if (opts.outline) {
      page.drawRectangle({ x: x0, y: yTop - h, width: sheet.labelW * MM, height: h, borderColor: rgb(0.7, 0.7, 0.7), borderWidth: 0.3 });
    }
    const caption = qrCaption(item);
    if (caption === null || geo.captionMm <= 0) {
      const qrTop = yTop - ((sheet.labelH - geo.qrMm) / 2) * MM;
      drawQr(page, qrContent(item), x0 + sheet.padding * MM, qrTop, geo.qrMm);
    } else {
      // QR зменшено на висоту підпису й відцентровано в тій самій колонці; артикул — під ним.
      const qrX = x0 + (sheet.padding + (geo.qrMm - geo.skuQrMm) / 2) * MM;
      const qrTop = yTop - ((sheet.labelH - geo.qrMm) / 2) * MM;
      drawQr(page, qrContent(item), qrX, qrTop, geo.skuQrMm);
      const cap = fit(regular, caption, geo.skuQrMm * MM, geo.captionMm * MM * 0.72, 3.5);
      const capW = regular.widthOfTextAtSize(cap.text, cap.size);
      const colX = x0 + sheet.padding * MM;
      const capY = qrTop - geo.skuQrMm * MM - geo.captionMm * MM * 0.75;
      page.drawText(cap.text, { x: colX + (geo.qrMm * MM - capW) / 2, y: capY, size: cap.size, font: regular });
    }

    // Текст: заголовок жирним (код комірки або SKU), підпис, мітка для ручного введення внизу.
    const textX = x0 + geo.textX * MM;
    const textW = geo.textW * MM;
    const scale = sheet.labelH / 37; // кеглі розраховані на етикетку 37 мм заввишки
    const { title, subtitle } = labelText(item);
    const t = fit(bold, title, textW, (item.kind === 'bin' || item.kind === 'rack' ? 15 : 12) * scale, 5);
    let y = yTop - sheet.padding * MM - t.size;
    page.drawText(t.text, { x: textX, y, size: t.size, font: bold });
    const subSize = Math.max(5, 7.5 * scale);
    for (const line of subtitle ? wrap(regular, subtitle, subSize, textW, sheet.labelH >= 29 ? 3 : 2) : []) {
      y -= subSize * 1.2;
      page.drawText(line, { x: textX, y, size: subSize, font: regular });
    }
    const codeSize = Math.max(5, 7 * scale);
    const code = fit(regular, `${PREFIX[item.kind]}: ${spacedLabel(item.label)}`, textW, codeSize, 4.5);
    page.drawText(code.text, { x: textX, y: yTop - h + sheet.padding * MM, size: code.size, font: regular, color: rgb(0.25, 0.25, 0.25) });
  });

  if (pages.length === 0) pdf.addPage([A4.w * MM, pageH]);
  return pdf.save();
}

// ───────────── Рядки довідників → етикетки (спільне для скрипта й адмінки) ─────────────

/** Рядки з бази в тому вигляді, як їх вибирають скрипт і адмінка. */
export interface LabelData {
  warehouse: { code: string; name: string };
  bins: Array<{ code: string; label: string; zone_code: string; zone_type: string; rack_code: string | null; is_active: boolean; /** Для підпису «Стелаж A-01, поличка 2». */ level?: number | null; position?: number | null }>;
  racks: Array<{ code: string; label: string }>;
  products: Array<{ sku: string; name: string; label: string; is_active: boolean }>;
  packs: Array<{ sku: string; product_name: string; name: string; factor: number; base_unit: string; label: string; is_active: boolean }>;
}

export const ZONE_NAMES: Record<string, string> = {
  receiving: 'Приймання',
  shipping: 'Відвантаження',
  defect: 'Брак',
  transit: 'В дорозі',
  storage: 'Зберігання',
};

const byCode = (a: { code: string }, b: { code: string }) => a.code.localeCompare(b.code, 'uk', { numeric: true });
const SERVICE_ORDER = ['receiving', 'shipping', 'defect', 'transit'];

/**
 * Активні комірки в порядку друку: службові (приймання, відвантаження, брак, транзит), далі
 * за стелажами. Той самий порядок, що на HTML-сторінці, щоб аркуші розкладалися по стелажах.
 */
export function orderedBins(data: LabelData) {
  const active = data.bins.filter((b) => b.is_active).sort(byCode);
  const service = active
    .filter((b) => b.zone_type !== 'storage')
    .sort((a, b) => SERVICE_ORDER.indexOf(a.zone_type) - SERVICE_ORDER.indexOf(b.zone_type) || byCode(a, b));
  const storage = active
    .filter((b) => b.zone_type === 'storage')
    .sort((a, b) => (a.rack_code ?? `~${a.zone_code}`).localeCompare(b.rack_code ?? `~${b.zone_code}`, 'uk', { numeric: true }) || byCode(a, b));
  return { service, storage };
}

/**
 * Коди, потрібні на стінах складу: полички, місця без стелажа й службові зони, без «В дорозі» (такого місця немає).
 * На відкритому складі (єдине місце зберігання) сканер просить лише код цього місця, тож і етикетка одна.
 */
export function warehouseBins<T extends { is_active: boolean }>(bins: T[], zoneType: (bin: T) => string | undefined): T[] {
  const active = bins.filter((b) => b.is_active);
  const storage = active.filter((b) => zoneType(b) === 'storage');
  return storage.length === 1 ? storage : active.filter((b) => zoneType(b) !== 'transit');
}

/** Підпис етикетки зберігання: «Стелаж A-01, поличка 2», а для підлоги — «Місце без стелажа» чи «Увесь склад». */
function shelfNote(b: LabelData['bins'][number], wide: ReadonlySet<string | null>, warehouseCode: string): string {
  if (b.rack_code === null && b.code === warehouseCode) return 'Увесь склад: прийняття й відвантаження';
  if (b.rack_code === null) return 'Місце без стелажа';
  if (b.level == null) return `Стелаж ${b.rack_code}`;
  return `Стелаж ${b.rack_code}, поличка ${b.level}${wide.has(b.rack_code) ? `, місце ${b.position}` : ''}`;
}

/** Рядки з бази → етикетки для PDF: комірки, стелажі, товари, упаковки (лише активні). */
export function labelItems(data: LabelData): LabelItem[] {
  const wh = data.warehouse.code;
  const { service, storage } = orderedBins(data);
  // Номер позиції потрібен лише там, де поличку поділено на кілька місць.
  const wide = new Set(data.bins.filter((b) => b.is_active && (b.position ?? 1) > 1).map((b) => b.rack_code));
  return [
    ...service.map((b): LabelItem => ({ kind: 'bin', label: b.label, warehouseCode: wh, code: b.code, note: ZONE_NAMES[b.zone_type] })),
    ...storage.map((b): LabelItem => ({ kind: 'bin', label: b.label, warehouseCode: wh, code: b.code, note: shelfNote(b, wide, wh) })),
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

