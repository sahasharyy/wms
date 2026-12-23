// Розбір таблиці товарів з Excel для імпорту в довідник (адмінка, етап 2).
//
// Вхід — рядки аркуша як масиви комірок (так їх віддає будь-яка бібліотека читання xlsx), перший
// непорожній рядок — заголовки. Назви колонок розпізнаються за синонімами без урахування регістру,
// тож підійде і вивантаження з BAS, і таблиця, зроблена вручну. Сервер (import_products) перевіряє
// все ще раз; тут ловимо те, що видно без бази, щоб показати помилки до відправки.

export type ImportField = 'sku' | 'old_sku' | 'name' | 'base_unit' | 'external_id' | 'pack_name' | 'pack_factor';

export interface ImportPack {
  name: string;
  factor: number;
}

export interface ImportRow {
  /** Номер рядка в Excel (з 1), щоб користувач знайшов його у файлі. */
  row: number;
  sku: string;
  /** Старий артикул: товар із ним перейменовується на sku, старий лишається серед попередніх. */
  old_sku?: string;
  name: string;
  base_unit?: string;
  external_id?: string;
  packs: ImportPack[];
}

export interface ImportIssue {
  row: number;
  message: string;
}

export interface ParsedImport {
  rows: ImportRow[];
  issues: ImportIssue[];
  /** Яка колонка файла (з 0) якому полю відповідає; для упаковок — пари назва + кількість. */
  columns: { sku: number; old_sku?: number; name: number; base_unit?: number; external_id?: number; packs: Array<{ name: number; factor: number }> };
  /** Заголовки, які не розпізнано: показуємо, щоб користувач бачив, що їх проігноровано. */
  ignored: string[];
}

const ALIASES: Record<ImportField, string[]> = {
  sku: ['артикул', 'sku', 'код товару', 'код', 'article', 'новий артикул'],
  old_sku: ['старий артикул', 'попередній артикул', 'колишній артикул', 'old sku', 'old_sku'],
  name: ['назва', 'найменування', 'назва товару', 'товар', 'name'],
  base_unit: ['одиниця', 'од', 'од.', 'одиниця виміру', 'од. виміру', 'unit', 'base_unit'],
  external_id: ['зовнішній код', 'код bas', 'код 1с', 'код 1c', 'external_id', 'external id'],
  pack_name: ['упаковка', 'назва упаковки', 'pack'],
  pack_factor: ['кількість в упаковці', 'к-сть в упаковці', 'шт в упаковці', 'коефіцієнт', 'коефіцієнт упаковки', 'factor'],
};

const normalizeHeader = (v: unknown) =>
  String(v ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

/** «Упаковка 2», «Кількість в упаковці (2)» → поле і номер пари. */
function matchHeader(raw: unknown): { field: ImportField; index: number } | null {
  const h = normalizeHeader(raw);
  if (!h) return null;
  const m = h.match(/^(.*?)\s*\(?(\d+)\)?$/);
  const candidates: Array<[string, number]> = [[h, 1]];
  if (m && m[1]) candidates.push([m[1].trim(), Number(m[2])]);
  for (const [text, index] of candidates) {
    for (const field of Object.keys(ALIASES) as ImportField[]) {
      if (ALIASES[field].includes(text)) return { field, index };
    }
  }
  return null;
}

/** Текст комірки: Excel віддає артикули-числа як number, дати як Date — усе зводимо до рядка. */
function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).replace(/\s+/g, ' ').trim();
}

/** Кількість в упаковці: ціле > 0; «12», «12 шт», 12.0 — так; «12,5», «0», «багато» — ні. */
export function parseFactor(v: unknown): number | null {
  if (typeof v === 'number') return Number.isInteger(v) && v > 0 ? v : null;
  const m = cellText(v).match(/^(\d{1,9})(?:\s*[a-zа-яіїєґ.]+)?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return n > 0 ? n : null;
}

const isBlank = (row: unknown[]) => row.every((c) => cellText(c) === '');

export function parseProductSheet(sheet: unknown[][]): ParsedImport {
  const headerAt = sheet.findIndex((r) => !isBlank(r));
  if (headerAt < 0) throw new ImportFormatError('Файл порожній');
  const header = sheet[headerAt]!;

  const single: Partial<Record<'sku' | 'old_sku' | 'name' | 'base_unit' | 'external_id', number>> = {};
  const packCols = new Map<number, { name?: number; factor?: number }>();
  const ignored: string[] = [];
  header.forEach((raw, col) => {
    const match = matchHeader(raw);
    if (!match) {
      if (cellText(raw)) ignored.push(cellText(raw));
      return;
    }
    if (match.field === 'pack_name' || match.field === 'pack_factor') {
      const pair = packCols.get(match.index) ?? {};
      if (match.field === 'pack_name') pair.name ??= col;
      else pair.factor ??= col;
      packCols.set(match.index, pair);
    } else if (single[match.field] === undefined) {
      single[match.field] = col;
    } else {
      ignored.push(cellText(raw));
    }
  });

  const missing = [single.sku === undefined && 'Артикул', single.name === undefined && 'Назва'].filter(Boolean);
  if (missing.length) {
    throw new ImportFormatError(`Не знайдено колонок: ${missing.join(', ')}. Перший рядок файла має містити заголовки.`);
  }
  const packs: Array<{ name: number; factor: number }> = [];
  for (const [index, pair] of [...packCols].sort(([a], [b]) => a - b)) {
    if (pair.name === undefined || pair.factor === undefined) {
      throw new ImportFormatError(
        `Упаковка${index > 1 ? ` ${index}` : ''}: потрібні дві колонки — «Упаковка» і «Кількість в упаковці»`,
      );
    }
    packs.push({ name: pair.name, factor: pair.factor });
  }

  const columns: ParsedImport['columns'] = { sku: single.sku!, old_sku: single.old_sku, name: single.name!, base_unit: single.base_unit, external_id: single.external_id, packs };
  const rows: ImportRow[] = [];
  const issues: ImportIssue[] = [];
  const firstRowBySku = new Map<string, number>();

  sheet.slice(headerAt + 1).forEach((cells, i) => {
    if (isBlank(cells)) return;
    const rowNo = headerAt + i + 2;
    const at = (col: number | undefined) => (col === undefined ? '' : cellText(cells[col]));
    const sku = at(columns.sku);
    const name = at(columns.name);
    if (!sku) issues.push({ row: rowNo, message: 'Порожній артикул' });
    if (!name) issues.push({ row: rowNo, message: 'Порожня назва' });
    const oldSku = at(columns.old_sku);
    // Старий артикул, що збігається з новим, — не перейменування.
    const renamed = oldSku && oldSku.toUpperCase() !== sku.toUpperCase() ? oldSku : '';
    for (const code of [sku, renamed]) {
      if (!code) continue;
      const first = firstRowBySku.get(code.toUpperCase());
      if (first !== undefined) issues.push({ row: rowNo, message: `Артикул ${code} уже є в рядку ${first}` });
      else firstRowBySku.set(code.toUpperCase(), rowNo);
    }

    const rowPacks: ImportPack[] = [];
    for (const p of columns.packs) {
      const packName = at(p.name);
      const rawFactor = cells[p.factor];
      if (!packName && cellText(rawFactor) === '') continue;
      const factor = parseFactor(rawFactor);
      if (!packName) issues.push({ row: rowNo, message: 'Кількість в упаковці без назви упаковки' });
      else if (factor === null) issues.push({ row: rowNo, message: `Упаковка «${packName}»: кількість має бути цілим числом більше нуля` });
      else rowPacks.push({ name: packName, factor });
    }

    const unit = at(columns.base_unit);
    const ext = at(columns.external_id);
    rows.push({ row: rowNo, sku, ...(renamed ? { old_sku: renamed } : {}), name, ...(unit ? { base_unit: unit } : {}), ...(ext ? { external_id: ext } : {}), packs: rowPacks });
  });

  if (rows.length === 0) throw new ImportFormatError('У файлі немає рядків з товарами під заголовками');
  return { rows, issues, columns, ignored };
}

export class ImportFormatError extends Error {
  override name = 'ImportFormatError';
}

/** Відповідь import_products з бази. */
export interface ImportReport {
  applied: boolean;
  summary: { created: number; updated: number; unchanged: number; errors: number; packs_created: number; packs_replaced: number };
  rows: Array<{
    row: number;
    sku: string | null;
    status: 'created' | 'updated' | 'unchanged' | 'error';
    changes?: string[];
    errors?: string[];
    packs?: Array<{ name: string; factor: number; status: 'created' | 'replaced' | 'unchanged'; old_factor?: number }>;
  }>;
}
