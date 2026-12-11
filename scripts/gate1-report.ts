// Звіт гейту 1: чи кожна операція з кожного телефона дійшла на сервер рівно один раз.
//
//   SUPABASE_URL=… SUPABASE_SECRET_KEY=… node scripts/gate1-report.ts --expect 1a2b3c4d=500 --expect 9f8e7d6c=500
//
// Значення для --expect — з екрана «Гейт 1: навантаження» кожного телефона: перші 8 символів id
// і «Створено операцій усього». Без --expect звіт показує всі пристрої до їхнього максимального номера.
// Код виходу 0 — гейт пройдено, 1 — ні.
import { parseArgs } from 'node:util';
import { createClient } from '@supabase/supabase-js';
import { formatRanges, gateReport, type ServerDeviceRecord } from '../packages/core/src/gate.ts';

const { values: args } = parseArgs({ options: { expect: { type: 'string', multiple: true, default: [] } } });
const expected: Record<string, number> = {};
for (const e of args.expect ?? []) {
  const m = /^([0-9a-f-]{4,36})=(\d+)$/i.exec(e);
  if (!m) {
    console.error(`--expect ${e}: очікується <початок id>=<кількість>, наприклад 1a2b3c4d=500`);
    process.exit(2);
  }
  expected[m[1]!] = Number(m[2]);
}

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SECRET_KEY;
if (!url || !key) {
  console.error('Задайте SUPABASE_URL і SUPABASE_SECRET_KEY');
  process.exit(2);
}
const sb = createClient<any>(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

/** PostgREST віддає не більше 1000 рядків за запит — читаємо сторінками. */
async function all<T>(table: string, columns: string): Promise<T[]> {
  const out: T[] = [];
  const page = 1000;
  for (let from = 0; ; from += page) {
    const { data, error } = await sb.from(table).select(columns).order('device_id').range(from, from + page - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < page) return out;
  }
}

const movements = await all<{ device_id: string; device_seq: number }>('movements', 'device_id, device_seq');
const counts = await all<{ device_id: string; device_seq: number }>('inventory_bin_counts', 'device_id, device_seq');
const rejected = await all<{ device_id: string; error: string; payload: { device_seq?: number } }>('rejected_records', 'device_id, error, payload');
const records: ServerDeviceRecord[] = [
  ...movements.map((r) => ({ device_id: r.device_id, device_seq: Number(r.device_seq), kind: 'movement' as const })),
  ...counts.map((r) => ({ device_id: r.device_id, device_seq: Number(r.device_seq), kind: 'bin_count' as const })),
  ...rejected.map((r) => ({ device_id: r.device_id, device_seq: Number(r.payload?.device_seq ?? 0), kind: 'rejected' as const, error: r.error })),
];

const report = gateReport(records, Object.keys(expected).length ? expected : undefined);
const { data: mismatches, error: mmError } = await sb.rpc('stock_balance_mismatches');
if (mmError) throw new Error(`stock_balance_mismatches: ${mmError.message}`);

for (const r of report) {
  console.log(`\nПристрій ${r.device_id}`);
  console.log(`  очікувалось: ${r.expected ?? 'не задано'}; прийнято: ${r.accepted}; відхилено: ${r.rejected}`);
  if (r.missing.length) console.log(`  НЕ ДІЙШЛИ (${r.missing.length}): ${formatRanges(r.missing)}`);
  if (r.duplicated.length) console.log(`  ДУБЛІ: ${formatRanges(r.duplicated)}`);
  if (r.unexpected.length) console.log(`  номери понад очікуване: ${formatRanges(r.unexpected)}`);
  for (const [code, n] of Object.entries(r.rejectErrors)) console.log(`  відхилено «${code}»: ${n}`);
  console.log(`  ${r.ok ? 'OK' : 'НЕ ПРОЙДЕНО'}`);
}
const balancesOk = (mismatches ?? []).length === 0;
console.log(`\nЗалишки = журнал рухів: ${balancesOk ? 'так' : `НІ, розбіжностей: ${(mismatches ?? []).length}`}`);
const passed = report.length > 0 && report.every((r) => r.ok) && balancesOk;
console.log(passed ? '\nГЕЙТ 1: ПРОЙДЕНО' : '\nГЕЙТ 1: НЕ ПРОЙДЕНО');
process.exit(passed ? 0 : 1);
