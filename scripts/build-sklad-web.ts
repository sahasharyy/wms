// Веб-версія складського застосунку (apps/mobile у браузері): той самий код, що й APK, з камерою-сканером.
//
//   node scripts/build-sklad-web.ts [--out apps/mobile/dist-web]
//
// Адреса Supabase і publishable key — зі змінних EXPO_PUBLIC_SUPABASE_URL / EXPO_PUBLIC_SUPABASE_KEY,
// інакше з apps/mobile/.env.example (лише публічні значення). Крім `expo export --platform web` кладе поруч:
//   zxing_reader.wasm — розпізнавання QR у Safari (див. apps/mobile/src/lib/web-scanner.web.ts);
//   _headers          — COOP/COEP для Cloudflare Pages: без них локальна база (expo-sqlite у браузері) не відкриється.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const ROOT = join(import.meta.dirname, '..');
const MOBILE = join(ROOT, 'apps', 'mobile');
const { values: args } = parseArgs({ options: { out: { type: 'string', default: join(MOBILE, 'dist-web') } } });
const OUT = resolve(args.out!);

/** Публічні змінні з .env.example, якщо їх не задано в оточенні. */
function publicEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of readFileSync(join(MOBILE, '.env.example'), 'utf8').split('\n')) {
    const m = /^(EXPO_PUBLIC_[A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) env[m[1]!] = process.env[m[1]!] || m[2]!;
  }
  if (/sb_secret_/.test(Object.values(env).join(' '))) throw new Error('Секретний ключ Supabase не може йти у веб-збирання');
  return env;
}

export const SKLAD_HEADERS = `/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin
  Permissions-Policy: camera=(self), microphone=()
  X-Content-Type-Options: nosniff
/zxing_reader.wasm
  Cache-Control: public, max-age=2592000
`;

rmSync(OUT, { recursive: true, force: true });
const r = spawnSync('npx', ['expo', 'export', '--platform', 'web', '--output-dir', OUT], {
  cwd: MOBILE,
  stdio: 'inherit',
  env: { ...process.env, ...publicEnv(), CI: '1' },
});
if (r.status !== 0) process.exit(r.status ?? 1);

// zxing-wasm тієї версії, з якою працює barcode-detector (а його підтягує expo-camera).
const require = createRequire(join(MOBILE, 'package.json'));
const wasm = createRequire(require.resolve('barcode-detector')).resolve('zxing-wasm/reader/zxing_reader.wasm');
if (!existsSync(wasm)) throw new Error(`Немає ${wasm}`);
copyFileSync(wasm, join(OUT, 'zxing_reader.wasm'));
writeFileSync(join(OUT, '_headers'), SKLAD_HEADERS);
if (existsSync(join(OUT, '404.html'))) rmSync(join(OUT, '404.html')); // інакше Pages не віддає index.html для /scan тощо
console.log(`Веб-версію складу зібрано: ${OUT}`);
