// Друк етикеток за списком артикулів: артикул → кількість, підряд для багатьох товарів.
// Чиста логіка списку; пошук товару — findBySku (поточний чи попередній артикул).

/** Скільки етикеток одного товару за раз: та сама межа, що й у create_unit_labels. */
export const MAX_BATCH_QTY = 1000;

export interface BatchRow {
  productId: string;
  qty: number;
}

/** Кількість з поля введення: ціле від 1 до MAX_BATCH_QTY, інакше null. */
export function parseBatchQty(text: string): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= MAX_BATCH_QTY ? n : null;
}

/** Додає товар у список; повторний артикул додає кількість до наявного рядка (не більше межі). */
export function addToBatch(rows: BatchRow[], productId: string, qty: number): BatchRow[] {
  const i = rows.findIndex((r) => r.productId === productId);
  if (i < 0) return [...rows, { productId, qty }];
  return rows.map((r, k) => (k === i ? { ...r, qty: Math.min(MAX_BATCH_QTY, r.qty + qty) } : r));
}

export interface PastedBatchLine {
  code: string;
  /** null — кількість не вказано або вона некоректна. */
  qty: number | null;
  /** Сирий текст кількості, якщо вона некоректна (для повідомлення). */
  badQty?: string;
}

/**
 * Рядки, вставлені з Excel чи блокнота: «артикул<Tab>кількість», «артикул;кількість» або «артикул кількість»
 * (останнє слово — число). Порожні рядки пропускаються.
 */
export function parseBatchText(text: string): PastedBatchLine[] {
  const out: PastedBatchLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(/\t|;/).map((p) => p.trim()).filter(Boolean);
    let code: string;
    let qtyText: string | undefined;
    if (parts.length >= 2) {
      code = parts[0]!;
      qtyText = parts[1];
    } else {
      const m = /^(.*\S)\s+(\S+)$/.exec(line);
      if (m && /^\d+$/.test(m[2]!)) {
        code = m[1]!;
        qtyText = m[2];
      } else code = line;
    }
    if (qtyText === undefined) out.push({ code, qty: null });
    else {
      const qty = parseBatchQty(qtyText);
      out.push(qty === null ? { code, qty: null, badQty: qtyText } : { code, qty });
    }
  }
  return out;
}
