// out/_headers для Cloudflare Pages. Адреса Supabase — та, з якою щойно зібрано адмінку: інші сервери
// політика не пускає, тож навіть чужий скрипт на сторінці не мав би куди надіслати дані.
// 'unsafe-inline' для скриптів потрібен статичному експорту Next: дані сторінки він кладе в <script>.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import nextEnv from '@next/env';

const ADMIN = join(dirname(fileURLToPath(import.meta.url)), '..');
nextEnv.loadEnvConfig(ADMIN, false, { info() {}, error: console.error });
const supabase = process.env.NEXT_PUBLIC_SUPABASE_URL;
if (!supabase) throw new Error('NEXT_PUBLIC_SUPABASE_URL не задано');

const csp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  `connect-src 'self' ${new URL(supabase).origin}`,
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

writeFileSync(
  join(ADMIN, 'out', '_headers'),
  `/*
  Content-Security-Policy: ${csp}
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=()
`,
);
