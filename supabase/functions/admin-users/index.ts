// Edge Function admin-users: точка входу для Supabase Edge Runtime (Deno).
// Логіка — у handler.ts; тут лише ключі з оточення функції.
//
// Розгортання: supabase functions deploy admin-users --no-verify-jwt
// (JWT перевіряє сама функція через Auth, щоб працювали й нові асиметричні ключі підпису).
// Необов'язково: ALLOWED_ORIGINS="https://admin.example.com" — звідки дозволено кликати з браузера.
import { createHandler } from './handler.ts';

/** Секретний ключ: новий формат (SUPABASE_SECRET_KEYS, JSON) або класичний service_role JWT. */
function serviceKey(): string {
  const keys = Deno.env.get('SUPABASE_SECRET_KEYS');
  if (keys) {
    try {
      const parsed = JSON.parse(keys) as Record<string, string>;
      const key = parsed.default ?? Object.values(parsed)[0];
      if (key) return key;
    } catch {
      // Невідомий формат — пробуємо класичний ключ нижче.
    }
  }
  const legacy = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!legacy) throw new Error('Немає секретного ключа в оточенні функції');
  return legacy;
}

const handler = createHandler({
  url: Deno.env.get('SUPABASE_URL')!,
  serviceKey: serviceKey(),
  allowedOrigins: (Deno.env.get('ALLOWED_ORIGINS') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
});

Deno.serve(handler);
