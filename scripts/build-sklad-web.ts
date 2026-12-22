// Веб-версія складського застосунку (apps/mobile у браузері): той самий код, що й APK, з камерою-сканером.
//
//   node scripts/build-sklad-web.ts [--out apps/mobile/dist-web]
//
// Адреса Supabase і publishable key — зі змінних EXPO_PUBLIC_SUPABASE_URL / EXPO_PUBLIC_SUPABASE_KEY,
// інакше з apps/mobile/.env.example (лише публічні значення). Крім `expo export --platform web` кладе поруч:
//   zxing_reader.wasm — розпізнавання QR у Safari (див. apps/mobile/src/lib/web-scanner.web.ts);
//   sw.js, manifest.webmanifest, іконки — запуск без мережі й з початкового екрана (apps/mobile/web);
//   _headers          — COOP/COEP для Cloudflare Pages: без них локальна база (expo-sqlite у браузері) не відкриється.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve, sep } from 'node:path';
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
  Referrer-Policy: no-referrer
  Content-Security-Policy: frame-ancestors 'none'; base-uri 'none'; object-src 'none'
/zxing_reader.wasm
  Cache-Control: public, max-age=2592000
/sw.js
  Cache-Control: no-cache
`;

// Запуск завжди з головної, як в APK: вона сама веде на вхід, зміну пароля чи сканер. Інакше після
// перезавантаження на /queue застосунок з іконки лишився б без кнопки «Назад».
const PAGE_HEAD = `
    <script>if (location.pathname !== '/') history.replaceState(null, '', '/');</script>
    <link rel="manifest" href="/manifest.webmanifest" />
    <link rel="icon" type="image/png" href="/icon-192.png" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <meta name="theme-color" content="#F4F5F7" />
    <meta name="mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-title" content="Склад" />
  </head>`;

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** Замінює рівно одне входження: якщо Expo змінить розмітку, збирання впаде, а не тихо втратить офлайн. */
function replaceOnce(source: string, from: string, to: string): string {
  if (source.split(from).length !== 2) throw new Error(`Очікувалося одне входження: ${from}`);
  return source.replace(from, () => to);
}

/** Маніфест, іконки й сервіс-воркер із точним переліком файлів цього збирання. */
function addOfflineSupport(out: string): void {
  const web = join(MOBILE, 'web');
  for (const file of ['manifest.webmanifest', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png']) copyFileSync(join(web, file), join(out, file));

  const indexPath = join(out, 'index.html');
  const page = replaceOnce(replaceOnce(readFileSync(indexPath, 'utf8'), '<html lang="en">', '<html lang="uk">'), '</head>', PAGE_HEAD.trimStart());
  writeFileSync(indexPath, page);
  const entry = /\/_expo\/static\/js\/web\/entry-[0-9a-f]+\.js/.exec(page)?.[0];
  if (!entry) throw new Error('У index.html немає головного скрипта');

  const notAssets = new Set(['/index.html', '/metadata.json', '/_headers', '/sw.js']);
  const assets: Record<string, string> = {};
  for (const item of readdirSync(out, { recursive: true, withFileTypes: true })) {
    if (!item.isFile()) continue;
    const file = join(item.parentPath, item.name);
    const path = `/${relative(out, file).split(sep).join('/')}`;
    if (!notAssets.has(path)) assets[path] = sha256(readFileSync(file));
  }
  const list = JSON.stringify(Object.fromEntries(Object.entries(assets).sort(([a], [b]) => (a < b ? -1 : 1))), null, 2);
  const template = readFileSync(join(web, 'sw.js'), 'utf8');
  const version = sha256(template + page + list).slice(0, 12);
  const worker = replaceOnce(replaceOnce(replaceOnce(template, '__VERSION__', version), '__ENTRY__', entry), '__ASSETS__', list);
  writeFileSync(join(out, 'sw.js'), worker);
  console.log(`Офлайн-версія ${version}: ${Object.keys(assets).length} файлів`);
}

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
addOfflineSupport(OUT);
console.log(`Веб-версію складу зібрано: ${OUT}`);
