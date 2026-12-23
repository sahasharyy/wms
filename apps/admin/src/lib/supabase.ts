import { createClient } from '@supabase/supabase-js';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const key = process.env.NEXT_PUBLIC_SUPABASE_KEY ?? '';

export const isConfigured = url.startsWith('http') && key.length > 0;

// Без згенерованих типів схеми: рядки типізуються на місці запиту (lib/types.ts).
export const supabase = createClient<any>(isConfigured ? url : 'http://localhost:54321', isConfigured ? key : 'not-configured', {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
});

/** PostgREST віддає не більше 1000 рядків за запит; довідники більші, тож читаємо сторінками. */
export async function fetchAll<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  pageSize = 1000,
): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await page(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    all.push(...(data ?? []));
    if (!data || data.length < pageSize) return all;
  }
}
