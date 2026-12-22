// Повідомлення бази (коди WM…, hint українською) → текст для людини.

const KNOWN: Record<string, string> = {
  import_forbidden: 'Імпорт товарів доступний власнику й завідувачам складу',
  import_has_errors: 'У файлі є рядки з помилками; нічого не записано',
  pack_unit_factor_immutable: 'Кількість в упаковці не змінюється: створіть нову упаковку, а стару деактивуйте',
  bin_has_stock: 'У комірці є товар: спершу перемістіть його',
  label_immutable: 'Мітку не можна змінити: вона вже надрукована на етикетках',
};

export function humanError(e: unknown): string {
  if (!e) return 'Невідома помилка';
  const err = e as { message?: string; hint?: string; code?: string; details?: string };
  // Адмінка викладається раніше, ніж на базі застосовано міграцію: підказка PostgREST тут лише збила б із пантелику.
  if (err.code === 'PGRST202') return 'Ця можливість ще не ввімкнена в базі даних: потрібно застосувати міграцію';
  if (err.hint) return err.hint;
  const msg = err.message ?? String(e);
  if (KNOWN[msg]) return KNOWN[msg];
  if (err.code === '23505') return 'Такий код або артикул уже існує';
  if (err.code === '42501' || /row-level security|permission denied/i.test(msg)) return 'Недостатньо прав для цієї дії';
  if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) return 'Немає зв’язку з сервером. Адмінка працює лише онлайн.';
  return msg;
}
