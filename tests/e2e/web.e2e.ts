// Наскрізна перевірка мобільного застосунку у вебрежимі: вхід → склад → приймання → переміщення →
// довідка → черга, з синхронізацією через фейковий Supabase на PGlite (справжня схема й функції).
//
//   node tests/e2e/web.e2e.ts [--skip-build] [--shots <dir>]
//
// Потрібні: Node 24, Playwright із Chromium, react-native-web (npm install --no-save react-native-web@~0.21.4).
// Основні кроки сканують через ручне введення (ту саму гілку ScanFlow.manual); останній крок — справжня камера:
// Chromium отримує фейкове відео з QR комірки, а розпізнає його zxing-wasm з нашого ж сайту, як у Safari.
// Не перевіряє: камеру, звук і вібрацію, діалоги Alert (у react-native-web вони не показуються).
import { spawnSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { parseArgs } from 'node:util';
import { gateReport, type ServerDeviceRecord } from '../../packages/core/src/gate.ts';
import { qrMatrix } from '../../packages/labels/src/index.ts';
import { startFakeSupabase } from './fake-supabase.ts';
import { siteHeaders } from './pages-headers.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const { values: args } = parseArgs({
  options: {
    'skip-build': { type: 'boolean', default: false },
    shots: { type: 'string' },
    verbose: { type: 'boolean', default: false },
    out: { type: 'string', default: join(tmpdir(), 'wms-web-e2e') },
  },
});
const OUT = args.out!;
const SHOTS = args.shots;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const SUPABASE_PORT = 54321;
const WEB_PORT = 8090;

// ───────────── збирання ─────────────

if (!args['skip-build'] || !existsSync(join(OUT, 'index.html'))) {
  console.log('expo export --platform web …');
  // Те саме збирання, що й для Cloudflare Pages (з zxing_reader.wasm і _headers).
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'build-sklad-web.ts'), '--out', OUT], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    env: {
      ...process.env,
      // Змінні оточення мають пріоритет над apps/mobile/.env.
      EXPO_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${SUPABASE_PORT}`,
      EXPO_PUBLIC_SUPABASE_KEY: 'sb_publishable_e2e',
      EXPO_PUBLIC_GATE_TEST: '1',
      CI: '1',
    },
  });
  if (r.status !== 0) {
    console.error(r.stdout, r.stderr);
    process.exit(1);
  }
}

// ───────────── сервери ─────────────

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.css': 'text/css',
  '.png': 'image/png',
  '.ttf': 'font/ttf',
  '.wav': 'audio/wav',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

/** Підміна файлів сайту: крок оновлення «викладає» нову версію, не перезбираючи застосунок. */
const webOverride = new Map<string, string>();

const HEADERS = siteHeaders(join(OUT, '_headers'));
const web = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  let file = join(OUT, path);
  if (!existsSync(file) || statSync(file).isDirectory()) {
    file = existsSync(`${file}.html`) ? `${file}.html` : join(OUT, 'index.html');
  }
  // Серед них — cross-origin isolation: expo-sqlite у вебі працює у Worker із SharedArrayBuffer.
  res.writeHead(200, { ...HEADERS, 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
  const override = webOverride.get(file);
  if (override !== undefined) res.end(override);
  else createReadStream(file).pipe(res);
});
const startWeb = () => new Promise<void>((r) => web.listen(WEB_PORT, '127.0.0.1', r));
const stopWeb = () =>
  new Promise<void>((r) => {
    web.close(() => r());
    web.closeAllConnections();
  });
await startWeb();
const fake = await startFakeSupabase(SUPABASE_PORT);
const kom1 = fake.users.kom1!;
// Відкритий документ приймання: телефон отримує його з першою синхронізацією.
await fake.db.exec(`
  with d as (
    insert into documents (type, warehouse_id, status, external_ref)
    select 'receipt', id, 'open', 'Накладна 77' from warehouses where code = 'K1' returning id
  )
  insert into document_lines (document_id, line_no, product_id, qty_expected)
  select d.id, 1, p.id, 200 from d, products p where p.sku = 'BLT-M8x40'`);

// Товар «у коробці» з двома надрукованими наклейками: на складі його ще немає.
const unitSeed = (
  await fake.db.query<{ product: string; label: string }>(`
    with p as (insert into products (sku, name, storage_type) values ('PAINT-10', 'Фарба 10 л', 'box') returning id, label)
    insert into unit_labels (product_id, kind) select p.id, 'box' from p, generate_series(1, 2)
    returning (select p.label from p) as product, label`)
).rows;
const unitQr = (i: number) => `U:${unitSeed[i]!.product}/${unitSeed[i]!.label}`;

// ───────────── браузер ─────────────

const { chromium } = createRequire(import.meta.url)('playwright') as { chromium: { launch(opts?: object): Promise<any> } }; // Playwright — глобальний, без типів у проєкті
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 412, height: 915 } });
const problems: string[] = [];
page.on('pageerror', (e: Error) => problems.push(`pageerror: ${e.message}`));
page.on('console', (m: { type(): string; text(): string }) => {
  if (m.type() === 'error') problems.push(`console.error: ${m.text()}`);
  else if (args.verbose) console.log(`[browser ${m.type()}] ${m.text().slice(0, 300)}`);
});
page.on('requestfailed', (r: { url(): string; failure(): { errorText: string } | null }) => problems.push(`requestfailed: ${r.url().slice(0, 150)} ${r.failure()?.errorText ?? ''}`));

let stepNo = 0;
async function step(name: string, fn: () => Promise<void>): Promise<void> {
  stepNo += 1;
  process.stdout.write(`${stepNo}. ${name} … `);
  try {
    await fn();
    console.log('ok');
  } finally {
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${String(stepNo).padStart(2, '0')}-${name.replace(/[^\p{L}\d]+/gu, '-')}.png`) });
  }
}

const manualInput = () => page.getByPlaceholder('Код комірки або SKU вручну').filter({ visible: true }).first();
async function manual(text: string): Promise<void> {
  await manualInput().fill(text);
  await manualInput().press('Enter');
}
// Лише видимі: у стеку навігації лишаються приховані попередні екрани з тими самими написами.
const text = (t: string | RegExp) => page.getByText(t).filter({ visible: true }).first();

async function movements(): Promise<Array<{ product: string; from: string | null; to: string | null; qty: number }>> {
  const r = await fake.db.query<{ product: string; from: string | null; to: string | null; qty: number }>(
    `select p.sku as product, bf.code as from, bt.code as to, m.qty_base as qty
     from movements m join products p on p.id = m.product_id
     left join bins bf on bf.id = m.from_bin_id left join bins bt on bt.id = m.to_bin_id order by m.server_seq`,
  );
  return r.rows;
}

async function waitFor<T>(what: string, fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > until) throw new Error(`timeout: ${what}; last: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** Відео Y4M (кілька однакових кадрів 640×480) з QR посередині — для фейкової камери Chromium. */
function qrVideo(content: string): Buffer {
  const W = 640;
  const H = 480;
  const m = qrMatrix(content);
  const quiet = 4;
  const cell = Math.floor(360 / (m.length + 2 * quiet));
  const size = cell * (m.length + 2 * quiet);
  const x0 = Math.floor((W - size) / 2);
  const y0 = Math.floor((H - size) / 2);
  const y = Buffer.alloc(W * H, 235);
  for (let r = 0; r < m.length; r++)
    for (let c = 0; c < m.length; c++)
      if (m[r]![c])
        for (let dy = 0; dy < cell; dy++) y.fill(16, (y0 + (r + quiet) * cell + dy) * W + x0 + (c + quiet) * cell, (y0 + (r + quiet) * cell + dy) * W + x0 + (c + quiet + 1) * cell);
  const chroma = Buffer.alloc((W / 2) * (H / 2) * 2, 128);
  const frame = Buffer.concat([Buffer.from('FRAME\n'), y, chroma]);
  return Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`), ...Array.from({ length: 10 }, () => frame)]);
}

let failed = false;
try {
  await step('вхід', async () => {
    await page.goto(`http://127.0.0.1:${WEB_PORT}/`);
    if (!(await page.evaluate(() => self.crossOriginIsolated))) throw new Error('сторінка не cross-origin isolated: expo-sqlite у вебі не запрацює');
    await page.getByPlaceholder('Email').fill(kom1.email);
    await page.getByPlaceholder('Пароль').fill('wrong');
    if ((await page.getByPlaceholder('Пароль').getAttribute('type')) !== 'password') throw new Error('пароль не прихований');
    await text('Показати пароль').click();
    if ((await page.getByPlaceholder('Пароль').getAttribute('type')) === 'password') throw new Error('«Показати пароль» не спрацював');
    await text('Сховати пароль').click();
    await text('Увійти').click();
    await text('Неправильний email або пароль').waitFor();
    await page.getByPlaceholder('Пароль').fill(kom1.password);
    await text('Увійти').click();
  });

  await step('вибір складу', async () => {
    await text('K1 · Склад Київ (комірник)').click();
    await text('Приймаємо на поличку').waitFor();
    // Перша синхронізація: довідник складу в локальній копії.
    await waitFor('довідник', async () => (await text('Довідник ще не завантажено').count()) === 0, (v) => v);
  });

  await step('прийняття: товар до полички відхиляється, зона відвантаження — не поличка', async () => {
    await text('Скануйте поличку').waitFor();
    await manual('BLT-M8x40');
    await text('Спершу скануйте поличку').waitFor();
    await manual('SHP');
    await text('Класти можна на поличку зберігання або в зону приймання').waitFor();
  });

  await step('приймання 2 коробок і 5 штук болтів у RCV', async () => {
    await manual('RCV');
    await text('Поличка RCV').waitFor();
    await manual('BLT-M8x40');
    await text('Болт М8×40 DIN 933').waitFor();
    await page.getByLabel('Кількість').fill('205');
    await page.getByLabel('Кількість').press('Enter');
    await text('2 × Коробка + 5 шт (205 шт)').waitFor();
    await text('Прийняти 205 шт').click();
    await text(/^Прийнято: Болт/).waitFor();
    const m = await waitFor('рух на сервері', movements, (v) => v.length === 1);
    if (JSON.stringify(m) !== JSON.stringify([{ product: 'BLT-M8x40', from: null, to: 'RCV', qty: 205 }])) throw new Error(JSON.stringify(m));
    // Інша поличка — лише через кнопку в куті сканера.
    await manual('A-01-1-1');
    await text(/^Зараз вибрано поличку RCV/).waitFor();
    const change = page.getByRole('button', { name: 'Змінити поличку' }).filter({ visible: true });
    const box = (await change.boundingBox())!;
    if (box.x + box.width / 2 < 206) throw new Error(`кнопка не праворуч: ${JSON.stringify(box)}`);
    await change.click();
    await text('Скануйте поличку').waitFor();
    if (await change.count()) throw new Error('кнопка лишилась без вибраної полички');
  });

  await step('переміщення 120 шт з RCV в A-01-1-1', async () => {
    await text('Переміщення').click();
    await manual('RCV');
    await text('Джерело: RCV').waitFor();
    await manual('BLT-M8x40');
    await text('За обліком у комірці: 2 × Коробка + 5 шт (205 шт)').waitFor();
    // Товар із зони приймання: підказка, куди класти (товару ще ніде немає — порожні комірки, нижні рівні першими).
    await text('Куди покласти (підказка)').waitFor();
    await text('A-01-1-1 — порожня').waitFor();
    await page.getByLabel('Кількість').fill('120');
    await page.getByLabel('Кількість').press('Enter');
    await manual('A-01-1-1');
    await text(/^Перенесено: Болт/).waitFor();
    // Джерело лишається активним.
    await text('Скануйте товар або перенесіть усе з комірки').waitFor();
    await waitFor('другий рух на сервері', movements, (v) => v.length === 2);
  });

  await step('перенести весь вміст RCV в A-01-1-2', async () => {
    await text('Перенести весь вміст').click();
    await text('Увесь вміст:').waitFor();
    await text('Болт М8×40 DIN 933 — 85 шт').waitFor();
    await manual('A-01-1-2');
    await text(/^Перенесено весь вміст RCV → A-01-1-2/).waitFor();
    const m = await waitFor('третій рух', movements, (v) => v.length === 3);
    if (m[2]!.qty !== 85 || m[2]!.from !== 'RCV' || m[2]!.to !== 'A-01-1-2') throw new Error(JSON.stringify(m));
  });

  await step('довідка: комірка й товар', async () => {
    await text('Довідка').click();
    await manual('A-01-1-1');
    await text('BLT-M8x40 · Болт М8×40 DIN 933 — 1 × Коробка + 20 шт (120 шт)').waitFor();
    await manual('BLT-M8x40');
    await text('A-01-1-1 — 1 × Коробка + 20 шт (120 шт)').waitFor();
    await text('A-01-1-2 — 85 шт').waitFor();
  });

  await step('приймання за документом: прогрес і id документа на сервері', async () => {
    await page.getByRole('tab', { name: 'Прийняття' }).click();
    await text('Без документа').click();
    await text('Накладна 77').click();
    await text('ПР-K1-26-00001').waitFor();
    await manual('RCV');
    await text('Болт М8×40 DIN 933 — 0 / 200 шт').waitFor();
    await manual('BLT-M8x40');
    await page.getByLabel('Кількість').fill('150');
    await page.getByLabel('Кількість').press('Enter');
    await text('Прийняти 150 шт').click();
    // Спершу з черги телефона, потім — із підсумків сервера після синхронізації.
    await text('Болт М8×40 DIN 933 — 150 / 200 шт').waitFor();
    await waitFor(
      'рух із документом',
      async () => (await fake.db.query<{ n: number }>('select count(*)::int as n from movements where document_id is not null')).rows[0]!.n,
      (n) => n === 1,
    );
    const t = await fake.db.query<{ qty: number }>('select qty_done as qty from document_totals');
    if (JSON.stringify(t.rows) !== JSON.stringify([{ qty: 150 }])) throw new Error(JSON.stringify(t.rows));
    // Повернення до приймання без документа.
    await text('ПР-K1-26-00001').click();
    await page.getByRole('button', { name: 'Без документа' }).filter({ visible: true }).first().click();
    await text('Змінити · відкритих: 1').waitFor();
  });

  await step('відбір за замовленням: лист, комірка відвантаження, резерв знято', async () => {
    // Замовлення з листом відбору (як після «Сформувати лист відбору» в адмінці).
    await fake.db.exec(`
      with d as (
        insert into documents (type, warehouse_id, status, external_ref)
        select 'shipment', id, 'open', 'Клієнт 5' from warehouses where code = 'K1' returning id, warehouse_id
      ), l as (
        insert into document_lines (document_id, line_no, product_id, qty_expected)
        select d.id, 1, p.id, 30 from d, products p where p.sku = 'BLT-M8x40'
      )
      insert into reservations (document_id, product_id, bin_id, qty)
      select d.id, p.id, b.id, 30 from d, products p, bins b where p.sku = 'BLT-M8x40' and b.code = 'A-01-1-1' and b.warehouse_id = d.warehouse_id`);
    await text(/^Черга \(0\)/).click();
    await text('Синхронізувати зараз').click();
    await waitFor('синхронізація', async () => text('Черга порожня').count(), (n) => n > 0);
    await page.goBack();
    await page.getByRole('tab', { name: 'Відбір' }).click();
    await text('Оберіть замовлення').click();
    await text('Клієнт 5').click();
    await text('ВД-K1-26-00001').waitFor();
    await text('A-01-1-1 — Болт М8×40 DIN 933, 30 шт').waitFor();
    await manual('SHP');
    await text('Класти в SHP').waitFor();
    await manual('NUT-M8');
    await text('Спершу відскануйте комірку').waitFor();
    await manual('A-01-1-1');
    await manual('BLT-M8x40');
    await text('Відібрати 30 шт').click();
    await text(/^Відібрано: Болт/).waitFor();
    await text('Усе за листом відібрано').waitFor();
    await waitFor(
      'резерв знято на сервері',
      async () => (await fake.db.query<{ n: number }>('select count(*)::int as n from reservations')).rows[0]!.n,
      (n) => n === 0,
    );
    const m = (await movements()).at(-1);
    if (JSON.stringify(m) !== JSON.stringify({ product: 'BLT-M8x40', from: 'A-01-1-1', to: 'SHP', qty: 30 })) throw new Error(JSON.stringify(m));
  });

  await step('залишки сервера збігаються з журналом', async () => {
    const r = await fake.db.query<{ n: number }>('select count(*)::int as n from stock_balance_mismatches()');
    if (r.rows[0]!.n !== 0) throw new Error('stock_balance_mismatches');
    const b = await fake.db.query<{ code: string; qty: number }>(
      `select b.code, s.qty from stock_balances s join bins b on b.id = s.bin_id where s.qty <> 0 order by b.code`,
    );
    const got = JSON.stringify(b.rows);
    const want = JSON.stringify([
      { code: 'A-01-1-1', qty: 90 },
      { code: 'A-01-1-2', qty: 85 },
      { code: 'RCV', qty: 150 },
      { code: 'SHP', qty: 30 },
    ]);
    if (got !== want) throw new Error(got);
  });

  await step('наклейки: прийняття коробки з перерахунком, повтор відхиляється, вивантаження, повернення', async () => {
    const before = (await movements()).length;
    await page.getByRole('tab', { name: 'Прийняття' }).click();
    await manual('A-01-1-2');
    await text('Поличка A-01-1-2: скануйте товар').waitFor();
    await manual(unitQr(0));
    await text('Коробка · ' + unitSeed[0]!.label).waitFor();
    await text('Введіть кількість у коробці').waitFor();
    // Без кількості нічого далі не приймається.
    await manual('BLT-M8x40');
    await text('Спершу введіть кількість у коробці або скасуйте картку').waitFor();
    await page.getByLabel('Кількість у коробці').filter({ visible: true }).fill('24');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'поличка-коробка.png') });
    await text('Прийняти 24 шт').click();
    await text('Прийнято: Фарба 10 л, 24 шт → A-01-1-2').waitFor();
    const m = await waitFor('рух наклейки на сервері', movements, (v) => v.length === before + 1);
    if (JSON.stringify(m.at(-1)) !== JSON.stringify({ product: 'PAINT-10', from: null, to: 'A-01-1-2', qty: 24 })) throw new Error(JSON.stringify(m.at(-1)));
    // Друге «перше сканування» тієї ж наклейки.
    await manual(unitQr(0));
    await text('Ця наклейка вже на складі, комірка A-01-1-2. Для переміщення оберіть «Переміщення»').waitFor();
    // Друга наклейка ще не прийнята — вивантажити її не можна.
    await page.getByRole('tab', { name: 'Вивантаження' }).click();
    await manual(unitQr(1));
    await text('Цієї наклейки немає на складі: спершу прийміть її').waitFor();
    await manual(unitQr(0));
    // Наклейка унікальна: поличку не питаємо.
    await text('Вивантажено: Фарба 10 л, 24 шт ← A-01-1-2').waitFor();
    await text('Скануйте товар для відвантаження').waitFor();
    const u = await waitFor(
      'наклейка вивантажена на сервері',
      async () => (await fake.db.query<{ status: string }>(`select status from unit_labels where label = '${unitSeed[0]!.label}'`)).rows[0]!.status,
      (s) => s === 'shipped',
    );
    if (u !== 'shipped') throw new Error(u);
    const left = await fake.db.query<{ n: number }>(`select coalesce(sum(qty), 0)::int as n from stock_balances s join products p on p.id = s.product_id where p.sku = 'PAINT-10'`);
    if (left.rows[0]!.n !== 0) throw new Error(`залишок PAINT-10: ${left.rows[0]!.n}`);
    await manual(unitQr(0));
    await text('Цю наклейку вже вивантажено').waitFor();

    // Повернення: не вивантажену не повернути; коробку перераховують (повернулось 20 із 24).
    await page.getByRole('tab', { name: 'Повернення' }).click();
    await text('Повертаємо на поличку').waitFor();
    await manual('A-01-1-2');
    await text('Поличка A-01-1-2: скануйте товар').waitFor();
    await manual(unitQr(1));
    await text('Ця наклейка не вивантажувалась із цього складу — повертати нічого. Якщо її ще не приймали, оберіть «Прийняття»').waitFor();
    await manual(unitQr(0));
    await text('Скільки повернулось у коробці?').waitFor();
    // Поле вже містить вивантажені 24: набране з клавіатури має їх замінити, а не дописатися («2420»).
    const returned = page.getByLabel('Кількість у коробці').filter({ visible: true });
    await waitFor('підставлена кількість', () => returned.inputValue(), (v) => v === '24');
    await returned.click();
    await waitFor('число виділено', () => returned.evaluate((el: HTMLInputElement) => el.selectionEnd! - el.selectionStart!), (n) => n === 2);
    await page.keyboard.type('20');
    await text('Повернути 20 шт').click();
    await text('Повернено: Фарба 10 л, 20 шт → A-01-1-2').waitFor();
    const back = await waitFor(
      'повернення на сервері',
      async () => (await fake.db.query<{ status: string; qty: number }>(`select status, qty from unit_labels where label = '${unitSeed[0]!.label}'`)).rows[0]!,
      (r) => r.status === 'in_stock',
    );
    if (back.qty !== 20) throw new Error(JSON.stringify(back));
    const reason = await fake.db.query<{ reason: string }>(`select m.reason from movements m join unit_labels u on u.id = m.unit_label_id where u.label = '${unitSeed[0]!.label}' order by m.server_seq desc limit 1`);
    if (reason.rows[0]?.reason !== 'unit_returned') throw new Error(JSON.stringify(reason.rows));
    // Повернуту коробку знову вивантажуємо, щоб далі інвентаризація бачила полицю як раніше.
    await page.getByRole('tab', { name: 'Вивантаження' }).click();
    await manual(unitQr(0));
    await text('Вивантажено: Фарба 10 л, 20 шт ← A-01-1-2').waitFor();
    await waitFor(
      'повторне вивантаження на сервері',
      async () => (await fake.db.query<{ status: string }>(`select status from unit_labels where label = '${unitSeed[0]!.label}'`)).rows[0]!.status,
      (s) => s === 'shipped',
    );
  });

  await step('товар без наклейки: одразу на поличку й вивантаження з неї — сервер приймає обидва кроки', async () => {
    const before = (await movements()).length;
    await page.getByRole('tab', { name: 'Прийняття' }).click();
    await manual('A-01-2-1');
    await manual('NUT-M8');
    await page.getByLabel('Кількість').filter({ visible: true }).fill('9');
    await page.getByLabel('Кількість').filter({ visible: true }).press('Enter');
    await text('Прийняти 9 шт').click();
    await text(/^Прийнято: .+ → A-01-2-1$/).waitFor();
    await page.getByRole('tab', { name: 'Вивантаження' }).click();
    await manual('NUT-M8');
    await page.getByLabel('Кількість').filter({ visible: true }).fill('9');
    await page.getByLabel('Кількість').filter({ visible: true }).press('Enter');
    await manual('A-01-2-1');
    await text(/^Вивантажено: .+ ← A-01-2-1$/).waitFor();
    const all = await waitFor('чотири рухи', movements, (v) => v.length === before + 4);
    const got = JSON.stringify(all.slice(before).map((m) => [m.from, m.to, m.qty]));
    if (got !== JSON.stringify([[null, 'RCV', 9], ['RCV', 'A-01-2-1', 9], ['A-01-2-1', 'SHP', 9], ['SHP', null, 9]])) throw new Error(got);
    const rejected = await fake.db.query<{ n: number }>('select count(*)::int as n from rejected_records where error not like $1', ['unit_%']);
    if (rejected.rows[0]!.n) throw new Error('сервер відхилив рух');

    // Прийняте в зону приймання й не розміщене відвантажується кнопкою, без скану місця.
    await page.getByRole('tab', { name: 'Прийняття' }).click();
    await manual('RCV');
    await manual('NUT-M8');
    await text('Прийняти 1 шт').click();
    await text(/^Прийнято: .+ → RCV$/).waitFor();
    await page.getByRole('tab', { name: 'Вивантаження' }).click();
    await manual('NUT-M8');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'вивантаження-з-приймання.png') });
    await page.getByRole('button', { name: /^Відвантажити 1 шт з RCV$/ }).click();
    await text(/^Вивантажено: .+ ← RCV$/).waitFor();
    const more = await waitFor('ще три рухи', movements, (v) => v.length === before + 7);
    const tail = JSON.stringify(more.slice(before + 4).map((m) => [m.from, m.to, m.qty]));
    if (tail !== JSON.stringify([[null, 'RCV', 1], ['RCV', 'SHP', 1], ['SHP', null, 1]])) throw new Error(tail);
  });

  await step('інвентаризація стелажа: сліпий перерахунок, порожня комірка, розбіжності на сервері', async () => {
    await fake.db.exec(`
      insert into documents (type, warehouse_id, status, scope_rack_id, note)
      select 'inventory', warehouse_id, 'open', rack_id, 'Стелаж A-01' from bins where code = 'A-01-1-1'`);
    await text(/^Черга \(0\)/).click();
    await text('Синхронізувати зараз').click();
    await waitFor('синхронізація', async () => text('Черга порожня').count(), (n) => n > 0);
    await page.goBack();
    await text('Інвентаризація').click();
    await text('ІН-K1-26-00001').waitFor();
    await text(/^Перераховано 0 з \d+ комірок/).waitFor();
    await manual('BLT-M8x40');
    await text('Спершу відскануйте комірку').waitFor();
    await manual('A-01-1-1');
    await manual('BLT-M8x40');
    await page.getByLabel('Кількість').filter({ visible: true }).fill('88');
    await page.getByLabel('Кількість').filter({ visible: true }).press('Enter');
    await text('Показати облік').click();
    await text(/^Болт М8×40 DIN 933 — /).waitFor();
    await text('Комірку перераховано').click();
    await text('A-01-1-1: перераховано, позицій 1').waitFor();
    await text(/^Перераховано 1 з \d+ комірок/).waitFor();
    // Порожня комірка — лише після підтвердження.
    await manual('A-01-1-2');
    page.once('dialog', (d: { accept(): Promise<void> }) => void d.accept());
    await text('Комірку перераховано').click();
    await text('A-01-1-2: порожня, записано').waitFor();
    const disc = await waitFor(
      'розбіжності на сервері',
      async () =>
        (
          await fake.db.query<{ code: string; expected: number; actual: number }>(
            `select b.code, d.expected, d.actual from discrepancies d join bins b on b.id = d.bin_id where d.cause = 'inventory' order by b.code`,
          )
        ).rows,
      (r) => r.length === 2,
    );
    if (JSON.stringify(disc) !== JSON.stringify([{ code: 'A-01-1-1', expected: 90, actual: 88 }, { code: 'A-01-1-2', expected: 85, actual: 0 }])) throw new Error(JSON.stringify(disc));
    await page.goBack();
  });

  await step('черга: усе відправлено', async () => {
    await text(/^Черга \(0\)/).click();
    await text('Синхронізувати зараз').waitFor();
    await text('Синхронізувати зараз').click();
    await waitFor('черга очищена', async () => text('Черга порожня').count(), (n) => n > 0);
  });

  await step('гейт 1: офлайн-генерація, автосинхронізація, звіт', async () => {
    await text('Гейт 1: навантаження').click();
    await text('Генератор операцій').waitFor();
    const deviceShort = (await page.getByText(/^[0-9a-f]{8}$/).filter({ visible: true }).first().textContent())!.trim();
    const seqBefore = Number(await page.getByLabel('Останній номер операції').filter({ visible: true }).textContent());
    const serverBefore = (await movements()).length;

    await page.context().setOffline(true);
    await text('Офлайн').waitFor();
    await page.getByLabel('Кількість операцій').fill('60');
    await text('Створити 60 операцій').click();
    await text(/^Записано 60 операцій за/).waitFor({ timeout: 60_000 });
    await text('60 операцій очікують відправки').waitFor();
    const seqAfter = Number(await page.getByLabel('Останній номер операції').filter({ visible: true }).textContent());
    if (seqAfter !== seqBefore + 60) throw new Error(`device_seq ${seqBefore} → ${seqAfter}`);
    if ((await movements()).length !== serverBefore) throw new Error('офлайн-операції потрапили на сервер');

    // Мережа повертається: черга має піти сама, без кнопки.
    await page.context().setOffline(false);
    const records = await waitFor(
      'автосинхронізація після появи мережі',
      async () =>
        (
          await fake.db.query<ServerDeviceRecord>(
            `select device_id, device_seq::int as device_seq, 'movement' as kind from movements
             union all select device_id, device_seq::int, 'bin_count' from inventory_bin_counts`,
          )
        ).rows,
      (rows) => rows.length === seqAfter,
      60_000,
    );
    const [r] = gateReport(records, { [deviceShort]: seqAfter });
    if (!r?.ok) throw new Error(JSON.stringify(r));
    await text('Усе відправлено').waitFor();
  });

  await step('без мережі й без сайту: застосунок відкривається з нуля, операція чекає й відправляється сама', async () => {
    await page.goBack();
    await text('Застосунок збережено на телефоні: відкриється і без мережі.').waitFor();
    const before = (await movements()).length;
    // Сайту немає зовсім (не лише прапорець офлайну в браузері): сторінка, код і wasm — тільки зі збереженої копії.
    await stopWeb();
    await page.context().setOffline(true);
    try {
      await page.goto(`http://127.0.0.1:${WEB_PORT}/scan`);
      await text('Офлайн').waitFor();
      if (!(await page.evaluate(() => self.crossOriginIsolated))) throw new Error('копія без COOP/COEP: локальна база не відкриється');
      const range = await page.evaluate(async () => {
        const sound = performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.endsWith('.wav'));
        if (!sound) return 'звук не завантажувався';
        const part = await fetch(sound, { headers: { Range: 'bytes=0-1' } });
        return `${part.status} ${(await part.arrayBuffer()).byteLength}`;
      });
      if (range !== '206 2') throw new Error(`звук частинами (Safari): ${range}`);
      await manual('RCV');
      await text('Поличка RCV').waitFor();
      await manual('BLT-M8x40');
      await page.getByLabel('Кількість').fill('7');
      await page.getByLabel('Кількість').press('Enter');
      await text('Прийняти 7 шт').click();
      await text(/^Прийнято: Болт/).waitFor();
      await text(/^1 операці/).waitFor();
      // Закрили й відкрили ще раз — операція на місці.
      // Старт з /queue веде на сканер: інакше в застосунку з іконки не було б кнопки «Назад».
      await page.goto(`http://127.0.0.1:${WEB_PORT}/queue`);
      await text(/^Черга \(1\)/).click();
      await text('Очікує відправки').waitFor();
      // Вихід із невідправленим питає підтвердження; відмова лишає в застосунку.
      const question = page.waitForEvent('dialog').then(async (d: { message(): string; dismiss(): Promise<void> }) => {
        await d.dismiss();
        return d.message();
      });
      await text('Вийти').click();
      if (!/невідправлені операції/.test(await question)) throw new Error('немає попередження про чергу');
      await text('Очікує відправки').waitFor();
    } finally {
      await startWeb();
      await page.context().setOffline(false);
    }
    const all = await waitFor('офлайн-операція на сервері', movements, (v) => v.length === before + 1);
    if (all.at(-1)!.qty !== 7) throw new Error(JSON.stringify(all.at(-1)));
    await text('Усе відправлено').waitFor();
  });

  await step('нова версія сайту: пошкоджена не встановлюється, справна — за кнопкою', async () => {
    const swFile = join(OUT, 'sw.js');
    const indexFile = join(OUT, 'index.html');
    const sw = readFileSync(swFile, 'utf8');
    const version = /const VERSION = '([0-9a-f]+)'/.exec(sw)![1]!;
    const checkUpdate = () => page.evaluate(async () => void (await (await navigator.serviceWorker.getRegistration())!.update().catch(() => undefined)));
    const cacheNames = (): Promise<string[]> => page.evaluate(() => caches.keys());

    // Викладання обірвалося: один файл не той, що в переліку.
    webOverride.set(swFile, sw.replace(version, 'broken').replace(/("\/icon-192\.png": ")[0-9a-f]{64}/, `$1${'0'.repeat(64)}`));
    await checkUpdate();
    await waitFor(
      'пошкоджену версію відкинуто',
      () => page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())!.installing),
      (installing) => !installing,
    );
    if ((await cacheNames()).join() !== `wms-sklad-${version}`) throw new Error(`кеші: ${await cacheNames()}`);
    if (await text('Є нова версія — оновити').count()) throw new Error('пропонує пошкоджену версію');

    webOverride.set(swFile, sw.replace(version, 'next'));
    webOverride.set(indexFile, readFileSync(indexFile, 'utf8').replace('</head>', '<meta name="e2e-next" content="1" /></head>'));
    await checkUpdate();
    await text('Є нова версія — оновити').waitFor();
    if (await page.locator('meta[name="e2e-next"]').count()) throw new Error('версія змінилася без дозволу');
    await text('Є нова версія — оновити').click();
    await page.locator('meta[name="e2e-next"]').waitFor({ state: 'attached' });
    await text(/^Черга \(0\)/).click();
    await text('Робота без мережі').waitFor();
    await waitFor('лишилася тільки нова копія', cacheNames, (names) => names.join() === 'wms-sklad-next');
    webOverride.clear();
  });

  await step('вихід; інший користувач не бачить складу попереднього', async () => {
    const signIn = async (user: { email: string; password: string }) => {
      await page.getByPlaceholder('Email').fill(user.email);
      await page.getByPlaceholder('Пароль').fill(user.password);
      await text('Увійти').click();
    };
    const signOut = async () => {
      await text(/^Черга \(0\)/).click();
      await text('Вийти').click();
      await page.getByPlaceholder('Пароль').waitFor();
    };
    await text('Вийти').click();
    await page.getByPlaceholder('Пароль').waitFor();
    // Той самий користувач повертається до свого складу: копія на телефоні лишилася.
    await signIn(kom1);
    await text('Зараз: K1 · Склад Київ').waitFor();
    await text('Назад до сканування').click();
    await signOut();
    await signIn(fake.users.kom2!);
    await text('K2 · Другий склад (комірник)').waitFor();
    if (await text(/K1|Назад до сканування/).count()) throw new Error('видно склад попереднього користувача');
  });

  await step('відкритий склад: код складу → прийняти чи відвантажити → лише товари', async () => {
    await fake.db.exec(`
      with z as (insert into zones (warehouse_id, code, name, type, x, y, width, height)
                 select id, 'A', 'Зберігання', 'storage', 0, 0, 50, 30 from warehouses where code = 'K2' returning id, warehouse_id)
      insert into bins (warehouse_id, zone_id, code, x, y, width, height) select warehouse_id, id, 'K2', 0, 0, 50, 30 from z`);
    const floor = (await fake.db.query<{ label: string }>(`select label from bins where code = 'K2'`)).rows[0]!.label;
    const before = (await movements()).length;
    await text('K2 · Другий склад (комірник)').click();
    const qty = async (n: number) => {
      await page.getByLabel('Кількість').filter({ visible: true }).fill(String(n));
      await page.getByLabel('Кількість').filter({ visible: true }).press('Enter');
    };
    await text('Скануйте код складу').waitFor();
    await manual(`B:${floor}`);
    await text('Прийняти чи відвантажити?').waitFor();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'відкритий-склад-вибір.png') });
    await text('Прийняти товар').click();
    await text('Прийняття: скануйте товар').waitFor();
    await manual('NUT-M8');
    await qty(9);
    await manual('BLT-M8x40');
    await text('Прийняти 1 шт').click();
    await text(/^Прийнято: Болт.+ → K2$/).waitFor();
    await page.getByRole('button', { name: 'Змінити дію' }).click();
    await text('Відвантажити товар').click();
    await page.getByRole('tab', { name: 'Вивантаження', selected: true }).waitFor();
    await manual('NUT-M8');
    await qty(4);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'відкритий-склад-відвантаження.png') });
    await text('Відвантажити 4 шт').click();
    await text(/^Вивантажено: .+ ← K2$/).waitFor();
    const all = await waitFor('рухи відкритого складу', movements, (v) => v.length === before + 6);
    const got = JSON.stringify(all.slice(before).map((m) => [m.from, m.to, m.qty]));
    if (got !== JSON.stringify([[null, 'RCV', 9], ['RCV', 'K2', 9], [null, 'RCV', 1], ['RCV', 'K2', 1], ['K2', 'SHP', 4], ['SHP', null, 4]])) throw new Error(got);
  });

  await step('камера: QR комірки з відео розпізнається (zxing-wasm з нашого сайту), приймання в RCV; ліхтарик без підтримки — пояснення', async () => {
    const rcv = (await fake.db.query<{ label: string }>(`select label from bins where code = 'RCV'`)).rows[0]!.label;
    const video = join(OUT, '..', 'wms-web-e2e-camera.y4m');
    writeFileSync(video, qrVideo(`B:${rcv}`));
    // Повний Chromium (не headless shell): лише він віддає фейкову камеру; BarcodeDetector у ньому немає — працює поліфіл, як у Safari.
    const camBrowser = await chromium.launch({ channel: 'chromium', args: ['--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${video}`] });
    try {
      const cam = await camBrowser.newPage({ viewport: { width: 412, height: 915 }, permissions: ['camera'] });
      const wasmRequests: string[] = [];
      cam.on('request', (r: { url(): string }) => {
        if (r.url().endsWith('.wasm')) wasmRequests.push(r.url());
      });
      cam.on('pageerror', (e: Error) => problems.push(`pageerror (камера): ${e.message}`));
      const camConsole: string[] = [];
      cam.on('console', (m: { type(): string; text(): string }) => camConsole.push(`${m.type()}: ${m.text().slice(0, 200)}`));
      const camText = (t: string | RegExp) => cam.getByText(t).filter({ visible: true }).first();
      await cam.goto(`http://127.0.0.1:${WEB_PORT}/`);
      await cam.getByPlaceholder('Email').fill(kom1.email);
      await cam.getByPlaceholder('Пароль').fill(kom1.password);
      await camText('Увійти').click();
      await camText('K1 · Склад Київ (комірник)').click();
      await camText('Приймаємо на поличку').waitFor();
      const allow = camText('Дозволити камеру');
      if (await allow.isVisible().catch(() => false)) await allow.click();
      try {
        await camText('Поличка RCV').waitFor({ timeout: 30_000 });
      } catch (e) {
        if (SHOTS) await cam.screenshot({ path: join(SHOTS, 'камера-помилка.png') });
        throw new Error(`${e instanceof Error ? e.message.split('\n')[0] : e}; wasm: ${JSON.stringify(wasmRequests)}; консоль: ${camConsole.slice(-8).join(' | ')}`);
      }
      const zxing = wasmRequests.filter((u) => u.includes('zxing'));
      if (!zxing.length || zxing.some((u) => !u.startsWith(`http://127.0.0.1:${WEB_PORT}/`))) throw new Error(`zxing wasm не з нашого сайту: ${JSON.stringify(wasmRequests)}`);
      // Ліхтарик: у фейкової камери Chromium його немає — застосунок має це сказати, а не мовчки нічого не робити.
      await cam.getByText('Ліхтарик', { exact: true }).filter({ visible: true }).click();
      await camText(/^У цьому браузері камера не дає керувати ліхтариком/).waitFor();
      // Камера з ліхтариком (як Chrome на Android чи новий Safari): підставляємо можливість torch і пишемо, що просять.
      await cam.evaluate(() => {
        const w = window as unknown as { __torch: unknown[] };
        w.__torch = [];
        const proto = MediaStreamTrack.prototype as unknown as Record<string, unknown>;
        const caps = proto.getCapabilities as () => object;
        const apply = proto.applyConstraints as (c?: object) => Promise<void>;
        proto.getCapabilities = function (this: MediaStreamTrack) {
          return { ...caps.call(this), torch: true };
        };
        proto.applyConstraints = function (this: MediaStreamTrack, c?: { advanced?: Array<{ torch?: boolean }> }) {
          for (const a of c?.advanced ?? []) if ('torch' in a) w.__torch.push(a.torch);
          return apply.call(this, c).catch(() => undefined);
        };
      });
      await cam.getByText('Ліхтарик', { exact: true }).filter({ visible: true }).click();
      await camText('Ліхтарик: увімк.').waitFor();
      const torchCalls = (await cam.evaluate(() => (window as unknown as { __torch: unknown[] }).__torch)) as boolean[];
      if (!torchCalls.includes(true)) throw new Error(`ліхтарик не ввімкнено: ${JSON.stringify(torchCalls)}`);
      if (await camText(/^У цьому браузері камера не дає/).isVisible().catch(() => false)) throw new Error('пояснення не зникло');
      await camText('Ліхтарик: увімк.').click();
      await cam.getByText('Ліхтарик', { exact: true }).filter({ visible: true }).waitFor();
      if (SHOTS) await cam.screenshot({ path: join(SHOTS, `${String(stepNo).padStart(2, '0')}-камера.png`) });
    } finally {
      await camBrowser.close();
    }
  });
} catch (e) {
  failed = true;
  console.log('FAILED');
  console.error(e instanceof Error ? e.message : e);
} finally {
  await browser.close();
  await fake.close();
  web.close();
}

const relevant = problems.filter((p) => !/Download the React DevTools/.test(p));
if (relevant.length) {
  console.log('\nПомилки в консолі браузера:');
  for (const p of relevant) console.log(' -', p.slice(0, 400));
}
console.log(failed ? '\nE2E: FAILED' : '\nE2E: OK');
process.exit(failed ? 1 : 0);
