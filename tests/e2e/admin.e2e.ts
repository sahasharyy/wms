// Наскрізна перевірка веб-адмінки на локальному стенді (Postgres + PostgREST + заглушка Auth, tests/stack):
// ролі, товари, імпорт з Excel, редактор плану (мишею), пошук артикула на плані, етикетки, користувачі.
// Після кожного кроку результат звіряється прямо в базі.
//
//   node tests/e2e/admin.e2e.ts [--skip-build] [--shots <dir>]
//
// Потрібні: Node 24, PostgreSQL, PostgREST (POSTGREST_BIN або в PATH), Playwright із Chromium.
import { spawnSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { parseArgs } from 'node:util';
import { PDFDocument } from 'pdf-lib';
import { buildXlsx } from '../../apps/admin/src/lib/xlsx.ts';
import { startStack, STACK_PASSWORD, type StackUser } from '../stack/stack.ts';
import { siteHeaders } from './pages-headers.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const ADMIN = join(ROOT, 'apps', 'admin');
const { values: args } = parseArgs({
  options: {
    'skip-build': { type: 'boolean', default: false },
    shots: { type: 'string' },
  },
});
const SHOTS = args.shots;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const PORT = 54321;
const WEB_PORT = 8092;
const OUT = join(ADMIN, 'out');

// ───────────── збирання ─────────────
if (!args['skip-build'] || !existsSync(join(OUT, 'index.html'))) {
  console.log('next build …');
  const r = spawnSync('npm', ['run', 'build'], {
    cwd: ADMIN,
    encoding: 'utf8',
    env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${PORT}`, NEXT_PUBLIC_SUPABASE_KEY: 'sb_publishable_local' },
  });
  if (r.status !== 0) {
    console.error(r.stdout, r.stderr);
    process.exit(1);
  }
}

// ───────────── сервери ─────────────
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf', '.txt': 'text/plain', '.ico': 'image/x-icon', '.json': 'application/json' };
const HEADERS = siteHeaders(join(OUT, '_headers'));
const web = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  let file = join(OUT, path);
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file)) file = join(OUT, '404.html');
  res.writeHead(200, { ...HEADERS, 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
});
await new Promise<void>((r) => web.listen(WEB_PORT, '127.0.0.1', r));
const stack = await startStack({ port: PORT });
const q = (sql: string) => stack.sql(sql).trim();

const { chromium } = createRequire(import.meta.url)('playwright') as { chromium: { launch(): Promise<any> } };
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
const problems: string[] = [];
let expectHttpErrors = 0;
page.on('pageerror', (e: Error) => problems.push(`pageerror: ${e.message}`));
page.on('response', (r: any) => {
  if (r.status() >= 400) {
    if (expectHttpErrors > 0) expectHttpErrors--;
    else problems.push(`крок ${stepNo}: http ${r.status()} ${r.request().method()} ${r.url()} ${r.request().postData() ?? ''}`);
  }
});
page.on('dialog', (d: any) => d.accept());

const base = `http://127.0.0.1:${WEB_PORT}`;
let stepNo = 0;
async function step(title: string, fn: () => Promise<void>) {
  stepNo++;
  const t0 = Date.now();
  try {
    await fn();
    console.log(`✓ ${stepNo}. ${title} (${Date.now() - t0} мс)`);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${String(stepNo).padStart(2, '0')}.png`) });
  } catch (e) {
    console.log(`✗ ${stepNo}. ${title}`);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${String(stepNo).padStart(2, '0')}-fail.png`) });
    throw e;
  }
}
function expectEq<T>(actual: T, expected: T, what: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: очікувалось ${JSON.stringify(expected)}, отримано ${JSON.stringify(actual)}`);
}

async function login(user: StackUser, password = STACK_PASSWORD) {
  await page.goto(`${base}/login/`);
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Пароль').fill(password);
  await page.getByRole('button', { name: 'Увійти' }).click();
}
async function expectFocused(locator: { evaluate(fn: (el: Element) => boolean): Promise<boolean> }) {
  for (let i = 0; i < 50; i++) {
    if (await locator.evaluate((el: Element) => el === document.activeElement)) return;
    await page.waitForTimeout(20);
  }
  throw new Error('фокус не повернувся в поле');
}
async function logout() {
  await page.getByRole('button', { name: 'Вийти' }).click();
  await page.waitForURL('**/login/');
}
const nav = (name: string) => page.getByRole('navigation').getByRole('link', { name, exact: true }).click();

/** Екранні координати точки плану (м): та сама формула «вмістити склад», що й у PlanCanvas. */
async function planPoint(xm: number, ym: number) {
  const box = await page.locator('.plan-canvas canvas').first().boundingBox();
  const W = Number(q(`select layout_width_m from warehouses where code = 'K1'`));
  const H = Number(q(`select layout_height_m from warehouses where code = 'K1'`));
  const pad = 32;
  const scale = Math.min((box.width - 2 * pad) / W, (box.height - 2 * pad) / H);
  const ox = (box.width - W * scale) / 2;
  const oy = (box.height - H * scale) / 2;
  return { x: box.x + ox + xm * scale, y: box.y + oy + ym * scale };
}

/** Рухи від комірника kom1, як їх відправляє телефон (push_batch). */
let e2eDeviceSeq = 0;
const e2eDevice = crypto.randomUUID();
/** Комірка — «КОД» на K1 або «СКЛАД/КОД». */
function binId(code: string | null) {
  if (!code) return null;
  const [wh, c] = code.includes('/') ? code.split('/') : ['K1', code];
  return q(`select id from bins where code = '${c}' and warehouse_id = (select id from warehouses where code = '${wh}')`);
}
const productId = (sku: string) => q(`select id from products where sku = '${sku}'`);

/** Пакет від комірника kom1, як його відправляє телефон (push_batch); повертає результати записів. */
async function pushBatch(movements: unknown[], binCounts: unknown[]): Promise<Array<{ status: string; error?: string }>> {
  const user = stack.users.kom1!;
  const res = await fetch(`${stack.url}/rest/v1/rpc/push_batch`, {
    method: 'POST',
    headers: { authorization: `Bearer ${stack.token(user)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ p_batch: { device_id: e2eDevice, device_name: 'e2e', device_clock: new Date().toISOString(), movements, bin_counts: binCounts } }),
  });
  if (!res.ok) throw new Error(`push_batch ${res.status} ${await res.text()}`);
  return ((await res.json()) as { results: Array<{ status: string; error?: string }> }).results;
}

async function pushMoves(moves: Array<{ sku: string; from: string | null; to: string | null; qty: number; doc?: string }>) {
  const user = stack.users.kom1!;
  const results = await pushBatch(
    moves.map((m) => ({
      id: crypto.randomUUID(), product_id: productId(m.sku), from_bin_id: binId(m.from), to_bin_id: binId(m.to),
      qty_base: m.qty, document_id: m.doc ?? null, reason: null, reverses_movement_id: null, user_id: user.id,
      device_seq: ++e2eDeviceSeq, created_at_device: new Date().toISOString(),
    })),
    [],
  );
  if (results.some((r) => r.status === 'rejected')) throw new Error(JSON.stringify(results));
}

/** Перерахунок комірки з телефона kom1. */
async function pushCount(doc: string, bin: string, lines: Array<[string, number]>) {
  const [r] = await pushBatch([], [
    { id: crypto.randomUUID(), document_id: doc, bin_id: binId(bin), user_id: stack.users.kom1!.id, device_seq: ++e2eDeviceSeq,
      counted_at_device: new Date().toISOString(), lines: lines.map(([sku, qty]) => ({ product_id: productId(sku), qty })) },
  ]);
  return r!;
}

try {
  await step('комірник не входить в адмінку; «Показати» відкриває введений пароль', async () => {
    await page.goto(`${base}/login/`);
    const pass = page.getByLabel('Пароль');
    await pass.fill('видно-що-ввів');
    expectEq(await pass.getAttribute('type'), 'password', 'пароль прихований');
    await page.getByRole('button', { name: 'Показати' }).click();
    expectEq(await pass.getAttribute('type'), 'text', 'пароль показано');
    await page.getByRole('button', { name: 'Сховати' }).click();
    expectEq(await pass.getAttribute('type'), 'password', 'пароль знову прихований');
    await login(stack.users.kom1!);
    await page.getByText('Веб-адмінка доступна власнику').waitFor();
    await logout();
  });

  await step('менеджер з продажу бачить план і товари без редагування', async () => {
    await login(stack.users.sales!);
    await page.getByRole('heading', { name: 'Огляд' }).waitFor();
    await nav('План складу');
    await page.locator('.plan-canvas canvas').first().waitFor();
    expectEq(await page.getByRole('button', { name: 'Редагувати план' }).count(), 0, 'кнопка редагування плану');
    await nav('Товари');
    await page.getByRole('cell', { name: 'BLT-M8x40', exact: true }).waitFor();
    expectEq(await page.getByRole('button', { name: 'Новий товар' }).count(), 0, 'кнопка нового товару');
    expectEq(await page.getByRole('link', { name: 'Користувачі' }).count(), 0, 'розділ користувачів');
    await logout();
  });

  await step('завідувач створює товар з упаковкою', async () => {
    await login(stack.users.zav!);
    await nav('Товари');
    await page.getByRole('button', { name: 'Новий товар' }).click();
    const dlg = page.getByRole('dialog');
    await dlg.getByLabel('Артикул (SKU)').fill('E2E-1');
    await dlg.getByLabel('Назва').fill('Тестовий товар');
    await dlg.getByRole('button', { name: 'Зберегти' }).click();
    await page.getByRole('link', { name: 'E2E-1' }).click();
    await dlg.getByLabel('Назва упаковки').fill('Коробка');
    await dlg.getByLabel('Кількість в упаковці').fill('10');
    await dlg.getByRole('button', { name: 'Додати' }).click();
    await dlg.getByText('Коробка = 10 шт').waitFor();
    await dlg.getByRole('button', { name: 'Закрити' }).click();
    await page.getByRole('cell', { name: 'Коробка 10', exact: true }).waitFor();
    expectEq(q(`select count(*) from pack_units u join products p on p.id = u.product_id where p.sku = 'E2E-1' and u.factor = 10`), '1', 'упаковка в базі');
  });

  await step('імпорт з Excel: прев’ю, заміна упаковки, новий товар', async () => {
    const oldLabel = q(`select u.label from pack_units u join products p on p.id = u.product_id where p.sku = 'E2E-1'`);
    const file = join(tmpdir(), 'wms-admin-e2e.xlsx');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      file,
      buildXlsx([
        ['Артикул', 'Назва', 'Упаковка', 'Кількість в упаковці'],
        ['E2E-1', 'Тестовий товар', 'Коробка', 12],
        ['E2E-2', 'Другий тестовий', '', ''],
      ]),
    );
    await page.getByRole('link', { name: 'Імпорт з Excel' }).click();
    await page.getByLabel('Файл Excel').setInputFiles(file);
    await page.getByText('замінених упаковок: 1').waitFor();
    expectEq(q(`select count(*) from products where sku = 'E2E-2'`), '0', 'прев’ю нічого не пише');
    await page.getByRole('button', { name: 'Імпортувати' }).click();
    await page.getByText('Імпорт записано.').waitFor();
    expectEq(
      q(`select string_agg(u.factor || ':' || u.is_active || ':' || (u.label = '${oldLabel}'), ',' order by u.factor) from pack_units u join products p on p.id = u.product_id where p.sku = 'E2E-1'`),
      '10:false:true,12:true:false',
      'стара упаковка деактивована, нова з новою міткою',
    );
    expectEq(q(`select count(*) from products where sku = 'E2E-2'`), '1', 'новий товар');

    // Перейменування колонкою «Старий артикул»: товар той самий, старий артикул лишається за ним.
    const label2 = q(`select label from products where sku = 'E2E-2'`);
    writeFileSync(file, buildXlsx([['Артикул', 'Старий артикул', 'Назва'], ['E2E-2N', 'E2E-2', 'Другий тестовий']]));
    await nav('Товари');
    await page.getByRole('link', { name: 'Імпорт з Excel' }).click();
    await page.getByLabel('Файл Excel').setInputFiles(file);
    await page.getByText('змінено: артикул E2E-2 → E2E-2N').waitFor();
    await page.getByRole('button', { name: 'Імпортувати' }).click();
    await page.getByText('Імпорт записано.').waitFor();
    expectEq(q(`select sku || '|' || array_to_string(old_skus, ',') from products where label = '${label2}'`), 'E2E-2N|E2E-2', 'перейменовано зі старим артикулом');
    // Пошук у списку за старим артикулом; у картці старий артикул можна прибрати.
    await nav('Товари');
    await page.getByPlaceholder(/Пошук/).fill('e2e-2');
    await page.getByRole('row', { name: /E2E-2N.*раніше: E2E-2/ }).waitFor();
    await page.getByRole('link', { name: 'E2E-2N' }).click();
    const dlg = page.getByRole('dialog');
    await dlg.getByRole('button', { name: 'Прибрати попередній артикул E2E-2' }).click();
    await dlg.getByRole('button', { name: 'Зберегти' }).click();
    for (let i = 0; i < 30 && q(`select cardinality(old_skus) from products where label = '${label2}'`) !== '0'; i++) await page.waitForTimeout(100);
    expectEq(q(`select cardinality(old_skus) from products where label = '${label2}'`), '0', 'попередній артикул прибрано');
    await page.getByPlaceholder(/Пошук/).fill('');
  });

  await step('план: нова зона і новий стелаж', async () => {
    await nav('План складу');
    await page.locator('.plan-canvas canvas').first().waitFor();
    await page.getByRole('button', { name: 'Редагувати план' }).click();
    await page.getByRole('button', { name: 'Нова зона' }).click();
    await page.getByText(/Зону \w+ додано/).waitFor();
    const zone = q(`select code || ' ' || x || ' ' || y || ' ' || width || ' ' || height from zones where type = 'storage' and code not in ('A', 'B') and deleted_at is null`);
    console.log(`   зона: ${zone}`);
    await page.getByRole('button', { name: 'Новий стелаж' }).click();
    await page.getByText(/Стелаж .+ додано/).waitFor();
    const [code, bins] = q(`select r.code || '|' || count(b.*) from racks r join bins b on b.rack_id = r.id join zones z on z.id = r.zone_id
                            where z.code = '${zone.split(' ')[0]}' group by r.code`).split('|');
    expectEq(bins, '4', `по одній комірці на поличку нового стелажа ${code}`);
  });

  let rackCode = '';
  await step('перетягування стелажа мишею з прилипанням до сітки', async () => {
    const [code, x, y, zx, zy, zw, zh] = q(
      `select r.code || '|' || r.x || '|' || r.y || '|' || z.x || '|' || z.y || '|' || z.width || '|' || z.height from racks r join zones z on z.id = r.zone_id
        where z.code not in ('A', 'B') and r.deleted_at is null`,
    ).split('|');
    rackCode = code!;
    const from = await planPoint(Number(x) + 1, Number(y) + 0.5);
    // На 2 м праворуч і 1,5 м униз, з невеликим «тремтінням» руки — прилипання округлить до 0,25 м.
    const target = { x: Number(x) + 2, y: Number(y) + 1.5 };
    if (target.x + 2 > Number(zx) + Number(zw) || target.y + 1 > Number(zy) + Number(zh)) throw new Error('тест: ціль поза зоною');
    const to = await planPoint(target.x + 1 + 0.04, target.y + 0.5 - 0.03);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 5 });
    await page.mouse.move(to.x, to.y, { steps: 5 });
    await page.mouse.up();
    for (let i = 0; i < 50 && q(`select x from racks where code = '${code}' and deleted_at is null`) === x; i++) await page.waitForTimeout(100);
    expectEq(q(`select x || ',' || y from racks where code = '${code}' and deleted_at is null`), `${target.x.toFixed(2)},${target.y.toFixed(2)}`, 'нове місце стелажа');
  });

  await step('схема стелажа: 2 рівні × 2 позиції, одна комірка вимкнена, свій шаблон кодів', async () => {
    await page.getByLabel('Рівнів').fill('2');
    await page.getByLabel('Позицій на рівні').fill('2');
    await page.getByLabel('Шаблон кодів комірок').fill('{rack}.{level}{pos:2}');
    await page.getByRole('gridcell', { name: new RegExp(`^${rackCode.replace(/[-.]/g, '\\$&')}\\.201`) }).click();
    await page.getByRole('button', { name: 'Зберегти' }).click();
    await page.getByText(`Стелаж ${rackCode} збережено`).waitFor();
    expectEq(
      q(`select string_agg(b.code || ':' || b.is_active, ',' order by b.level, b.position) from bins b join racks r on r.id = b.rack_id where r.code = '${rackCode}' and r.deleted_at is null and b.level <= 2 and b.position <= 2`),
      `${rackCode}.101:true,${rackCode}.102:true,${rackCode}.201:false,${rackCode}.202:true`,
      'комірки після збереження',
    );
    expectEq(q(`select count(*) from bins b join racks r on r.id = b.rack_id where r.code = '${rackCode}' and b.is_active`), '3', 'активних комірок');
  });

  await step('копія стелажа і ряд із 3 стелажів', async () => {
    await page.getByRole('button', { name: 'Копіювати' }).click();
    await page.getByText(/Створено копію/).waitFor();
    const copy = q(`select code from racks where deleted_at is null order by sync_seq desc limit 1`);
    expectEq(q(`select count(*) filter (where is_active) || '/' || count(*) from bins b join racks r on r.id = b.rack_id where r.code = '${copy}'`), '3/4', `копія ${copy} зберігає вимкнену комірку`);
    await page.getByRole('button', { name: 'Ряд…' }).click();
    const dlg = page.getByRole('dialog');
    await dlg.getByLabel('Кількість').fill('3');
    // Уздовж X ряд не вміщається в зону C — діалог має це сказати, а не створити наполовину.
    await dlg.getByText('C-04 опиняється поза зоною зберігання').waitFor();
    await dlg.getByLabel('Уздовж осі').selectOption('y');
    await dlg.getByLabel('Крок, м').fill('1');
    await dlg.getByText(/Буде створено стелажів: 3/).waitFor();
    await dlg.getByRole('button', { name: 'Створити' }).click();
    await page.getByText('Створено стелажів: 3').waitFor();
    expectEq(q(`select count(*) from racks r join zones z on z.id = r.zone_id where z.code not in ('A', 'B') and r.deleted_at is null`), '5', 'стелажів у новій зоні');
  });

  await step('видалення стелажа вимикає його комірки', async () => {
    await page.getByRole('button', { name: 'Видалити', exact: true }).click();
    await page.getByText(/Стелаж .+ видалено/).waitFor();
    expectEq(q(`select count(*) from racks r join zones z on z.id = r.zone_id where z.code not in ('A', 'B') and r.deleted_at is null`), '4', 'стелажів після видалення');
    expectEq(q(`select count(*) from bins b join racks r on r.id = b.rack_id where r.deleted_at is not null and b.is_active`), '0', 'активних комірок видаленого стелажа');
  });

  await step('пошук артикула на плані, вміст і історія комірки', async () => {
    // Комірник приймає 7 шт BLT-M8x40 і кладе в A-01-2-3 (через ту саму push_batch, що й телефон).
    const k1 = `(select id from warehouses where code = 'K1')`;
    const ids = {
      rcv: q(`select id from bins where code = 'RCV' and warehouse_id = ${k1}`),
      bin: q(`select id from bins where code = 'A-01-2-3' and warehouse_id = ${k1}`),
      p: q(`select id from products where sku = 'BLT-M8x40'`),
    };
    const user = stack.users.kom1!;
    const mv = (seq: number, from: string | null, to: string) => ({
      id: crypto.randomUUID(), product_id: ids.p, from_bin_id: from, to_bin_id: to, qty_base: 7, document_id: null, reason: null,
      reverses_movement_id: null, user_id: user.id, device_seq: seq, created_at_device: new Date().toISOString(),
    });
    const res = await fetch(`${stack.url}/rest/v1/rpc/push_batch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${stack.token(user)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ p_batch: { device_id: crypto.randomUUID(), device_name: 'e2e', device_clock: new Date().toISOString(), bin_counts: [], movements: [mv(1, null, ids.rcv!), mv(2, ids.rcv!, ids.bin!)] } }),
    });
    if (!res.ok) throw new Error(`push_batch ${res.status} ${await res.text()}`);

    await page.reload();
    await page.locator('.plan-canvas canvas').first().waitFor();
    await page.getByLabel('Пошук артикула').fill('BLT');
    await page.getByText('Знайдено: 1 артикул(и)').waitFor();
    await page.getByRole('cell', { name: 'A-01-2-3' }).click();
    await page.getByRole('heading', { name: 'Стелаж A-01' }).waitFor();
    await page.getByRole('heading', { name: 'Комірка A-01-2-3' }).waitFor();
    await page.getByRole('cell', { name: '+7' }).waitFor();
    await page.getByRole('cell', { name: 'з RCV' }).waitFor();
  });

  await step('телефон: меню згорнуте, план на всю ширину, дотик вибирає стелаж', async () => {
    const { devices } = createRequire(import.meta.url)('playwright') as { devices: Record<string, object> };
    const phone = await browser.newContext({ ...devices['iPhone 13'] });
    const m = await phone.newPage();
    m.on('pageerror', (e: Error) => problems.push(`pageerror (телефон): ${e.message}`));
    try {
      await m.goto(`${base}/login/`);
      await m.getByLabel('Email').fill(stack.users.zav!.email);
      await m.getByLabel('Пароль').fill(STACK_PASSWORD);
      await m.getByRole('button', { name: 'Увійти' }).click();
      const nav = m.getByRole('navigation');
      await nav.getByRole('button', { name: 'Меню' }).waitFor();
      if (await nav.getByRole('link', { name: 'План складу', exact: true }).isVisible()) throw new Error('меню на телефоні не згорнуте');
      await nav.getByRole('button', { name: 'Меню' }).click();
      await nav.getByRole('link', { name: 'План складу', exact: true }).click();
      await nav.getByRole('button', { name: 'Меню' }).waitFor();
      const canvas = m.locator('.plan-canvas canvas').first();
      await canvas.waitFor();
      const box = await canvas.boundingBox();
      const vw = m.viewportSize()!.width;
      if (!box || box.width < vw * 0.8 || box.height < 300) throw new Error(`план на телефоні замалий: ${JSON.stringify(box)}`);
      if (SHOTS) await m.screenshot({ path: join(SHOTS, `${String(stepNo).padStart(2, '0')}-phone-plan.png`) });
      // Центр стелажа A-01 (2..6 × 2..3 м) — та сама формула «вмістити склад», що й у PlanCanvas.
      const W = Number(q(`select layout_width_m from warehouses where code = 'K1'`));
      const H = Number(q(`select layout_height_m from warehouses where code = 'K1'`));
      const pad = 32;
      const scale = Math.min((box.width - 2 * pad) / W, (box.height - 2 * pad) / H);
      const ox = (box.width - W * scale) / 2;
      const oy = (box.height - H * scale) / 2;
      await m.touchscreen.tap(box.x + ox + 4 * scale, box.y + oy + 2.5 * scale);
      await m.getByRole('heading', { name: 'Стелаж A-01' }).waitFor();
    } finally {
      await phone.close();
    }
  });

  await step('комірку з товаром вимкнути не можна; етикетки стелажа в PDF', async () => {
    await page.getByRole('button', { name: 'Редагувати план' }).click();
    await page.getByRole('gridcell', { name: /^A-01-2-3 — залишок 7/ }).click();
    await page.getByText('Комірка A-01-2-3 має залишок 7').waitFor();
    const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Етикетки PDF' }).click()]);
    const pdf = await PDFDocument.load(readFileSync(await dl.path()));
    // 12 комірок на аркуші 3×8 → 1 сторінка.
    expectEq(pdf.getPageCount(), 1, 'сторінок PDF стелажа');
  });

  await step('місця без стелажів: додати, перетягнути, ряд, товар на місці, етикетка, видалення', async () => {
    const active = `rack_id is null and x is not null and is_active`;
    await page.getByLabel('Пошук артикула').fill('');
    await page.getByRole('button', { name: 'Місце без стелажа' }).click();
    await page.getByText('Місце A-M01 додано').waitFor();
    await page.getByRole('heading', { name: 'Місце A-M01' }).waitFor();
    const [x, y] = q(`select x || '|' || y from bins where ${active}`).split('|').map(Number) as [number, number];

    // На 0,5 м праворуч мишею.
    const from = await planPoint(x + 0.6, y + 0.4);
    const to = await planPoint(x + 1.1, y + 0.4);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 6 });
    await page.mouse.up();
    for (let i = 0; i < 50 && Number(q(`select x from bins where ${active}`)) === x; i++) await page.waitForTimeout(100);
    expectEq(q(`select x || ',' || y from bins where ${active}`), `${(x + 0.5).toFixed(2)},${y.toFixed(2)}`, 'нове розташування місця');

    // Ряд від вибраного місця: коди продовжуються, місця стають поруч.
    await page.locator('.side-panel').getByRole('button', { name: 'Ряд…' }).click();
    const dlg = page.getByRole('dialog');
    await dlg.getByLabel('Кількість').fill('3');
    await dlg.getByText('Буде створено місць: 3 (A-M02 … A-M04)').waitFor();
    await dlg.getByRole('button', { name: 'Створити' }).click();
    await page.getByText('Створено місць: 3').waitFor();
    expectEq(q(`select string_agg(code, ',' order by x) from bins where ${active}`), 'A-M01,A-M02,A-M03,A-M04', 'ряд місць');

    // Комірник кладе товар на місце; на плані його видно пошуком, а зайняте місце не видалити.
    await pushMoves([{ sku: 'BLT-M8x40', from: 'A-01-2-3', to: 'A-M01', qty: 7 }]);
    await page.reload();
    await page.locator('.plan-canvas canvas').first().waitFor();
    await page.getByLabel('Пошук артикула').fill('BLT');
    await page.getByRole('cell', { name: 'A-M01', exact: true }).click();
    await page.getByRole('heading', { name: 'Місце A-M01' }).waitFor();
    await page.getByRole('cell', { name: 'з A-01-2-3' }).waitFor();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'floor-places.png') });
    await page.getByRole('button', { name: 'Редагувати план' }).click();
    const remove = page.getByRole('button', { name: 'Видалити', exact: true });
    if (!(await remove.isDisabled())) throw new Error('місце з товаром можна видалити');

    const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Етикетка PDF' }).click()]);
    expectEq((await PDFDocument.load(readFileSync(await dl.path()))).getPageCount(), 1, 'сторінок PDF місця');

    await pushMoves([{ sku: 'BLT-M8x40', from: 'A-M01', to: 'A-01-2-3', qty: 7 }]);
    await page.reload();
    await page.locator('.plan-canvas canvas').first().waitFor();
    await page.getByRole('button', { name: 'Редагувати план' }).click();
    const spot = await planPoint(x + 1.1, y + 0.4);
    await page.mouse.click(spot.x, spot.y);
    await page.getByRole('heading', { name: 'Місце A-M01' }).waitFor();
    await remove.click();
    await page.getByText('Місце A-M01 видалено').waitFor();
    expectEq(q(`select count(*) from bins where ${active}`), '3', 'місць після видалення');
  });

  await step('сторінка етикеток: увесь склад у PDF', async () => {
    // По одному коду на поличку й місце без стелажа — з плану й зі сторінки однаково; службові зони — окремою галочкою на кожну.
    const k1 = `warehouse_id = (select id from warehouses where code = 'K1')`;
    const expected = Number(q(`select count(*) from bins b join zones z on z.id = b.zone_id where b.is_active and z.type = 'storage' and b.${k1}`));
    await page.getByRole('button', { name: 'Етикетки всього складу' }).click();
    const choice = page.getByRole('dialog');
    await choice.getByText(`Етикеток: ${expected}`, { exact: true }).waitFor();
    if (await choice.getByLabel(/В дорозі/).count()) throw new Error('«В дорозі» друкувати не можна');
    await choice.getByLabel(/RCV · Приймання/).check();
    await choice.getByLabel(/DEF · Брак/).check();
    await choice.getByText(`Етикеток: ${expected + 2}`, { exact: true }).waitFor();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'етикетки-зони-план.png') });
    await choice.getByLabel(/RCV · Приймання/).uncheck();
    await choice.getByLabel(/DEF · Брак/).uncheck();
    const [whole] = await Promise.all([page.waitForEvent('download'), choice.getByRole('button', { name: 'Завантажити PDF' }).click()]);
    expectEq((await PDFDocument.load(readFileSync(await whole.path()))).getPageCount(), Math.ceil(expected / 24), 'аркушів на весь склад');

    await nav('Етикетки');
    await page.getByRole('button', { name: 'усі', exact: true }).click();
    await page.getByText(/етикеток, аркушів: \d/).waitFor();
    const count = async () => Number((await page.getByText(/етикеток, аркушів/).innerText()).match(/^(\d+)/)![1]);
    const before = await count();
    await page.getByLabel(/Місця без стелажів/).check();
    expectEq(await count(), before + 3, 'етикеток разом із місцями без стелажів');
    await page.getByRole('button', { name: 'жоден' }).click();
    await page.getByLabel(/Місця без стелажів/).uncheck();
    await page.getByRole('button', { name: 'Вибрати весь склад' }).click();
    expectEq(await count(), expected, 'етикеток на весь склад');
    for (const [n, zone] of [/RCV · Приймання/, /SHP · Відвантаження/, /DEF · Брак/].entries()) {
      await page.getByLabel(zone).check();
      expectEq(await count(), expected + n + 1, `етикеток із зоною ${zone}`);
    }
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'етикетки-зони-сторінка.png') });
    await page.getByLabel(/SHP · Відвантаження/).uncheck();
    expectEq(await count(), expected + 2, 'зони незалежні одна від одної');
    const text = await page.getByText(/етикеток, аркушів/).innerText();
    const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Завантажити PDF' }).click()]);
    const pdf = await PDFDocument.load(readFileSync(await dl.path()));
    const sheets = Number(text.match(/аркушів: (\d+)/)![1]);
    expectEq(pdf.getPageCount(), sheets, 'сторінок PDF');
    await logout();
  });

  await step('приймання: документ з позиціями, етикетки на товар, поступ і завершення', async () => {
    await login(stack.users.zav!);
    await nav('Приймання');
    await page.getByText('Документів приймання ще немає').waitFor();
    await page.getByRole('link', { name: 'Нове приймання' }).click();
    await page.getByRole('heading', { name: 'Нове приймання' }).waitFor();
    await page.getByLabel('Накладна постачальника').fill('ТТН-501');
    // TAPE-50: коробка 36 шт → 80 = 2 коробки + 8 шт; LAMP-E27 без упаковки, всліпу.
    await page.getByLabel('Товар для документа').fill('TAPE-50');
    await page.getByLabel('Кількість нової позиції').fill('80');
    await page.getByRole('button', { name: 'Додати', exact: true }).click();
    await page.getByLabel('Товар для документа').fill('LAMP-E27');
    await page.getByLabel('Товар для документа').press('Enter');
    await page.getByLabel('Етикеток: TAPE-50 Товар (одиниця)').waitFor();
    expectEq(await page.getByLabel('Етикеток: TAPE-50 Товар (одиниця)').inputValue(), '8', 'етикеток TAPE-50 поштучно');
    expectEq(await page.getByLabel(/Етикеток: TAPE-50 Коробка/).inputValue(), '2', 'етикеток TAPE-50 на коробки');
    expectEq(await page.getByLabel('Етикеток: LAMP-E27 Товар (одиниця)').inputValue(), '1', 'етикеток LAMP-E27');
    await page.getByRole('button', { name: 'Створити документ' }).click();
    const year = String(new Date().getFullYear() % 100).padStart(2, '0');
    await page.getByRole('heading', { name: `Приймання ПР-K1-${year}-00001` }).waitFor();
    expectEq(
      q(`select string_agg(p.sku || ':' || coalesce(l.qty_expected::text, 'всліпу'), ',' order by l.line_no) from document_lines l join products p on p.id = l.product_id join documents d on d.id = l.document_id where d.number = 'ПР-K1-${year}-00001' and d.external_ref = 'ТТН-501'`),
      'TAPE-50:80,LAMP-E27:всліпу',
      'позиції в базі',
    );

    await page.getByLabel('Етикеток: LAMP-E27 Товар (одиниця)').fill('3');
    await page.getByText('13 етикеток').waitFor();
    const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Етикетки PDF' }).click()]);
    const pdf = await PDFDocument.load(readFileSync(await dl.path()));
    const sheets = Number((await page.getByText(/етикеток, аркушів/).innerText()).match(/аркушів: (\d+)/)![1]);
    expectEq(pdf.getPageCount(), sheets, 'сторінок PDF приймання');

    // Комірник приймає 30 шт TAPE-50 за документом (як телефон, через push_batch).
    const user = stack.users.kom1!;
    const docId = q(`select id from documents where number = 'ПР-K1-${year}-00001'`);
    const res = await fetch(`${stack.url}/rest/v1/rpc/push_batch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${stack.token(user)}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        p_batch: {
          device_id: crypto.randomUUID(), device_name: 'e2e', device_clock: new Date().toISOString(), bin_counts: [],
          movements: [{
            id: crypto.randomUUID(), product_id: q(`select id from products where sku = 'TAPE-50'`), from_bin_id: null,
            to_bin_id: q(`select id from bins where code = 'RCV' and warehouse_id = (select id from warehouses where code = 'K1')`), qty_base: 30,
            document_id: docId, reason: null, reverses_movement_id: null, user_id: user.id, device_seq: 1, created_at_device: new Date().toISOString(),
          }],
        },
      }),
    });
    if (!res.ok) throw new Error(`push_batch ${res.status} ${await res.text()}`);
    await page.reload();
    await page.getByRole('row', { name: /TAPE-50.*30.*частково/ }).waitFor();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${String(stepNo).padStart(2, '0')}-receipt.png`), fullPage: true });

    await page.getByRole('button', { name: 'Завершити' }).click();
    await page.getByText('Документ закрито').waitFor();
    expectEq(q(`select status from documents where id = '${docId}'`), 'done', 'стан документа');
    if (await page.getByRole('button', { name: 'Зберегти' }).count()) throw new Error('закритий документ можна редагувати');
    await nav('Приймання');
    await page.getByLabel('Стан документів').selectOption('done');
    await page.getByRole('link', { name: `ПР-K1-${year}-00001` }).waitFor();
    await logout();
  });

  await step('відвантаження: замовлення менеджера, лист відбору з резервом, відбір, завершення зі списанням', async () => {
    const year = String(new Date().getFullYear() % 100).padStart(2, '0');
    const number = `ВД-K1-${year}-00001`;
    // TAPE-50 на полиці: 30 шт із приймання переносяться в A-01-1-1.
    await pushMoves([{ sku: 'TAPE-50', from: 'RCV', to: 'A-01-1-1', qty: 30 }]);

    await login(stack.users.sales!);
    await nav('Відвантаження');
    await page.getByRole('link', { name: 'Нове замовлення' }).click();
    await page.getByRole('heading', { name: 'Нове замовлення' }).waitFor();
    await page.getByLabel('Замовлення клієнта').fill('Клієнт 12');
    await page.getByLabel('Товар для документа').fill('TAPE-50');
    await page.getByRole('button', { name: 'Додати', exact: true }).click();
    await page.getByText('Вкажіть кількість — ціле число більше нуля').waitFor();
    await page.getByLabel('Кількість нової позиції').fill('20');
    await page.getByRole('button', { name: 'Додати', exact: true }).click();
    await page.getByRole('button', { name: 'Створити документ' }).click();
    await page.getByRole('heading', { name: `Відвантаження ${number}` }).waitFor();
    expectEq(q(`select status from documents where number = '${number}'`), 'draft', 'замовлення — чернетка');
    expectEq(await page.getByRole('button', { name: 'Сформувати лист відбору' }).count(), 0, 'менеджер з продажу не формує лист');
    await logout();

    await login(stack.users.zav!);
    await nav('Відвантаження');
    await page.getByRole('link', { name: number }).click();
    await page.getByRole('button', { name: 'Сформувати лист відбору' }).click();
    await page.getByText('Лист відбору сформовано, усе зарезервовано.').waitFor();
    await page.getByRole('row', { name: /A-01-1-1.*TAPE-50.*20/ }).waitFor();
    const docId = q(`select id from documents where number = '${number}'`);
    expectEq(q(`select string_agg(b.code || ':' || r.qty, ',') from reservations r join bins b on b.id = r.bin_id where r.document_id = '${docId}'`), 'A-01-1-1:20', 'резерв');
    expectEq(q(`select available from stock_available s join products p on p.id = s.product_id join bins b on b.id = s.bin_id where p.sku = 'TAPE-50' and b.code = 'A-01-1-1'`), '10', 'доступне після резерву');

    // Комірник відбирає в зону відвантаження — резерв знімається.
    await pushMoves([{ sku: 'TAPE-50', from: 'A-01-1-1', to: 'SHP', qty: 20, doc: docId }]);
    await page.reload();
    await page.getByRole('row', { name: /TAPE-50.*20.*20.*відібрано/ }).waitFor();
    await page.getByText('Незібраних резервів немає').waitFor();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${String(stepNo).padStart(2, '0')}-shipment.png`), fullPage: true });

    await page.getByRole('button', { name: 'Завершити' }).click();
    await page.getByText(/Завершено: списано 20 од\./).waitFor();
    expectEq(q(`select status from documents where id = '${docId}'`), 'done', 'стан відвантаження');
    expectEq(q(`select coalesce(sum(s.qty), 0) from stock_balances s join bins b on b.id = s.bin_id join products p on p.id = s.product_id where b.code = 'SHP' and p.sku = 'TAPE-50'`), '0', 'SHP після списання');
    expectEq(q(`select count(*) from stock_balance_mismatches()`), '0', 'журнал і залишки');
    await logout();
  });

  await step('власник: склад зі службовими зонами і роль користувача', async () => {
    await login(stack.users.owner!);
    await nav('Склади');
    await page.getByRole('button', { name: 'Новий склад' }).click();
    const dlg = page.getByRole('dialog');
    await dlg.getByLabel('Код').fill('k9');
    await dlg.getByLabel('Назва').fill('Склад E2E');
    await dlg.getByRole('button', { name: 'Зберегти' }).click();
    await page.getByRole('heading', { name: /K9 · Склад E2E/ }).waitFor();
    expectEq(q(`select string_agg(z.code, ',' order by z.code) from zones z join warehouses w on w.id = z.warehouse_id where w.code = 'K9'`), 'DEF,RCV,SHP,TRN', 'службові зони');
    // Відкритий склад: одна галочка — одне місце на все приміщення з кодом складу й одна етикетка для нього.
    await page.getByRole('button', { name: 'Новий склад' }).click();
    await dlg.getByLabel('Код').fill('F1');
    await dlg.getByLabel('Назва').fill('Майданчик');
    await dlg.getByLabel('Один відкритий простір без стелажів').check();
    await dlg.getByRole('button', { name: 'Зберегти' }).click();
    await page.getByRole('heading', { name: /F1 · Майданчик/ }).waitFor();
    const openFloor = (wh: string) =>
      q(`select string_agg(b.code || ' ' || b.width::int || 'x' || b.height::int, ',') from bins b join zones z on z.id = b.zone_id join warehouses w on w.id = b.warehouse_id where w.code = '${wh}' and z.type = 'storage' and b.is_active`);
    expectEq(openFloor('F1'), 'F1 50x30', 'єдине місце відкритого складу');
    // Те саме для вже створеного порожнього складу — кнопкою на плані; далі кнопки немає.
    await nav('План складу');
    await page.getByLabel('Склад', { exact: true }).selectOption({ label: 'K9 · Склад E2E' });
    await page.getByRole('button', { name: 'Редагувати план' }).click();
    const whole = page.getByRole('button', { name: 'Увесь склад — одне місце' });
    await whole.click();
    await page.getByText('Увесь склад — одне місце K9: надрукуйте його QR-код').waitFor();
    await whole.waitFor({ state: 'detached' });
    expectEq(openFloor('K9'), 'K9 50x30', 'єдине місце з плану');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'відкритий-склад-план.png') });
    await nav('Етикетки');
    await page.getByRole('heading', { name: 'Етикетки' }).waitFor();
    await page.getByLabel('Склад', { exact: true }).selectOption({ label: 'K9 · Склад E2E' });
    await page.getByLabel(/A · Зберігання/).check();
    await page.getByText(/^1 етикеток, аркушів: 1/).waitFor();
    await nav('Користувачі');
    await page.getByLabel('Роль на складі K1: Комірник 1').selectOption('warehouse_manager');
    for (let i = 0; i < 30 && q(`select role from user_warehouses uw join profiles p on p.user_id = uw.user_id where p.full_name = 'Комірник 1'`) !== 'warehouse_manager'; i++) await page.waitForTimeout(100);
    expectEq(q(`select role from user_warehouses uw join profiles p on p.user_id = uw.user_id where p.full_name = 'Комірник 1'`), 'warehouse_manager', 'роль у базі');
    await logout();
  });

  await step('між складами: документ, відправка в «В дорозі» отримувача, часткове приймання, звіт «В дорозі»', async () => {
    const year = String(new Date().getFullYear() % 100).padStart(2, '0');
    const number = `МП-K1-${year}-00001`;
    await login(stack.users.owner!);
    await nav('Між складами');
    await page.getByLabel('Склад', { exact: true }).selectOption({ label: 'K1 · Склад Київ' });
    await page.getByText('Переміщень між складами ще немає').waitFor();
    await page.getByRole('link', { name: 'Нове переміщення' }).click();
    await page.getByRole('heading', { name: 'Нове переміщення між складами' }).waitFor();
    await page.getByLabel('Склад-отримувач').selectOption({ label: 'K9 · Склад E2E' });
    await page.getByLabel('Товар для документа').fill('TAPE-50');
    await page.getByLabel('Кількість нової позиції').fill('5');
    await page.getByRole('button', { name: 'Додати', exact: true }).click();
    await page.getByRole('button', { name: 'Створити документ' }).click();
    await page.getByRole('heading', { name: `Переміщення ${number}` }).waitFor();
    const docId = q(`select id from documents where number = '${number}'`);
    expectEq(q(`select w.code from documents d join warehouses w on w.id = d.counterpart_warehouse_id where d.id = '${docId}'`), 'K9', 'отримувач');

    // Комірник K1 відправляє 5 шт у «В дорозі» K9; комірник K9 приймає 3.
    await pushMoves([{ sku: 'TAPE-50', from: 'A-01-1-1', to: 'K9/TRN', qty: 5, doc: docId }]);
    q(`insert into user_warehouses (user_id, warehouse_id, role) values ('${stack.users.kom1!.id}', (select id from warehouses where code = 'K9'), 'storekeeper')`);
    await pushMoves([{ sku: 'TAPE-50', from: 'K9/TRN', to: 'K9/RCV', qty: 3, doc: docId }]);
    await page.reload();
    await page.getByRole('row', { name: /TAPE-50.*5.*5.*3.*відправлено/ }).waitFor();

    await nav('Між складами');
    await page.getByRole('heading', { name: 'В дорозі' }).waitFor();
    await page.getByRole('row', { name: new RegExp(`${number}.*K1 → K9.*TAPE-50.*5.*3.*2`) }).waitFor();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${String(stepNo).padStart(2, '0')}-transfers.png`), fullPage: true });
    await logout();
  });

  await step('інвентаризація за артикулом: перерахунок, розбіжність, затвердження коригуванням; відхилені операції', async () => {
    // TAPE-50 в A-01-1-1 за обліком 5 (30 − 20 відібрано − 5 відправлено на K9).
    expectEq(q(`select qty from stock_balances s join bins b on b.id = s.bin_id where b.code = 'A-01-1-1' and s.product_id = '${productId('TAPE-50')}'`), '5', 'облік до інвентаризації');
    await login(stack.users.zav!);
    await nav('Інвентаризація');
    await page.getByLabel('Склад', { exact: true }).selectOption({ label: 'K1 · Склад Київ' });
    await page.getByText('Завдань інвентаризації ще немає').waitFor();
    await page.getByRole('button', { name: 'Нова інвентаризація' }).click();
    const dlg = page.getByRole('dialog');
    await dlg.getByLabel('Що перераховувати').selectOption('products');
    await dlg.getByLabel('Артикули').fill('TAPE-50, NOPE-1');
    await dlg.getByRole('button', { name: 'Створити' }).click();
    await dlg.getByText('Невідомі артикули: NOPE-1').waitFor();
    await dlg.getByLabel('Артикули').fill('TAPE-50');
    await dlg.getByRole('button', { name: 'Створити' }).click();
    await page.getByRole('heading', { name: /Розбіжності · ІН-/ }).waitFor();
    const docId = q(`select id from documents where type = 'inventory'`);
    const number = q(`select number from documents where id = '${docId}'`);
    await page.getByRole('row', { name: new RegExp(`${number}.*Відкритий.*Артикули: TAPE-50`) }).waitFor();

    // Комірник перераховує: 3 замість 5.
    expectEq((await pushCount(docId, 'A-01-1-1', [['TAPE-50', 3]])).status, 'accepted', 'перерахунок прийнято');
    await page.reload();
    await page.getByRole('button', { name: number }).click();
    await page.getByRole('row', { name: /A-01-1-1.*TAPE-50.*5.*3.*-2.*Інвентаризація.*Відкрита/ }).waitFor();
    await page.getByRole('button', { name: 'Рухи після' }).click();
    await page.getByText('Після виявлення рухів цього товару через комірку не було.').waitFor();
    await page.getByLabel(/Обрати A-01-1-1 TAPE-50/).check();
    await page.getByLabel('Примітка до коригування').fill('E2E інвентаризація');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${String(stepNo).padStart(2, '0')}-inventory.png`), fullPage: true });
    await page.getByRole('button', { name: 'Затвердити (1)' }).click();
    await page.getByText(/Затверджено: документ коригування .*, рухів 1/).waitFor();
    expectEq(q(`select qty from stock_balances s join bins b on b.id = s.bin_id where b.code = 'A-01-1-1' and s.product_id = '${productId('TAPE-50')}'`), '3', 'облік після коригування');
    expectEq(q(`select status || ':' || note from documents where type = 'adjustment'`), 'done:E2E інвентаризація', 'документ коригування');
    expectEq(q(`select count(*) from stock_balance_mismatches()`), '0', 'журнал і залишки');
    await page.getByRole('row', { name: /A-01-1-1.*TAPE-50.*Затверджена/ }).waitFor();

    await page.getByRole('button', { name: 'Завершити' }).click();
    await page.getByRole('row', { name: new RegExp(`${number}.*Завершений`) }).waitFor();
    await nav('Розбіжності');
    await page.getByText('Розбіжностей немає.').waitFor();

    // Перерахунок за чужим документом сервер відхиляє — він з’являється у «Відхилених операціях».
    const shipment = q(`select id from documents where type = 'shipment'`);
    const rejected = await pushCount(shipment, 'A-01-1-2', []);
    expectEq(rejected.status, 'rejected', 'перерахунок за відвантаженням');
    await nav('Відхилені операції');
    await page.getByRole('row', { name: /Комірник 1.*Перерахунок комірки.*Комірка A-01-1-2, позицій 0.*document_not_found/ }).waitFor();
    await logout();
  });

  await step('залишки за товарами й місцями; звіти: оборот, журнал з Excel; пристрої з неправильним годинником', async () => {
    const k1 = q(`select id from warehouses where code = 'K1'`);
    const tape = productId('TAPE-50');
    const total = q(`select sum(qty) from stock_balances where warehouse_id = '${k1}' and product_id = '${tape}'`);
    const incoming = q(`select coalesce(sum(qty_base), 0) from movements where product_id = '${tape}' and to_warehouse_id = '${k1}' and from_warehouse_id is distinct from '${k1}'`);
    const outgoing = q(`select coalesce(sum(qty_base), 0) from movements where product_id = '${tape}' and from_warehouse_id = '${k1}' and to_warehouse_id is distinct from '${k1}'`);
    await login(stack.users.zav!);
    // «Огляд» веде на залишки саме цього складу.
    await page.getByRole('link', { name: /^Позицій із залишком/ }).first().click();
    await page.getByRole('heading', { name: 'Залишки' }).waitFor();
    await page.getByLabel('Склад', { exact: true }).selectOption({ label: 'K1 · Склад Київ' });
    await page.getByLabel('Артикул, назва або місце').fill('tape-50');
    await page.getByRole('row', { name: new RegExp(`TAPE-50.*Стрічка.*\\b${total}\\b.*A-01-1-1: 3`) }).waitFor();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${String(stepNo).padStart(2, '0')}-stock.png`) });
    await page.getByLabel('Показати', { exact: true }).selectOption('places');
    await page.getByRole('row', { name: /A-01-1-1.*Зберігання.*TAPE-50.*3/ }).waitFor();
    await page.getByLabel('Зона', { exact: true }).selectOption('defect');
    await page.getByText('За цими умовами нічого не знайдено.').waitFor();
    await page.getByLabel('Зона', { exact: true }).selectOption('');
    await page.getByLabel('Склад', { exact: true }).selectOption({ label: 'Усі склади' });
    await page.getByRole('row', { name: /A-01-1-1.*TAPE-50/ }).waitFor();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Вивантажити в Excel' }).click();
    const file = await (await download).path();
    expectEq(readFileSync(file).subarray(0, 2).toString(), 'PK', 'xlsx');

    await nav('Звіти');
    await page.getByRole('heading', { name: 'Звіти' }).waitFor();
    await page.getByLabel('Склад', { exact: true }).selectOption({ label: 'K1 · Склад Київ' });
    await page.getByLabel('Артикул або назва').fill('tape-50');
    await page.getByLabel('Звіт').selectOption('turnover');
    await page.getByRole('row', { name: new RegExp(`TAPE-50.*Стрічка.*\\b${incoming}\\b.*\\b${outgoing}\\b`) }).waitFor();
    await page.getByLabel('Звіт').selectOption('journal');
    await page.getByRole('row', { name: /TAPE-50.*A-01-1-1 → SHP.*ВД-K1-/ }).waitFor();
    await page.getByRole('row', { name: /TAPE-50.*2.*A-01-1-1 → списано.*КГ-K1-/ }).waitFor();
    await page.getByRole('row', { name: /TAPE-50.*5.*A-01-1-1 → склад K9.*МП-K1-/ }).waitFor();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${String(stepNo).padStart(2, '0')}-reports.png`), fullPage: true });

    // Телефон e2e з годинником, що поспішає на 10 хвилин.
    q(`update devices set last_clock_skew_ms = 600000 where id = '${e2eDevice}'`);
    await nav('Пристрої');
    await page.getByText('Неправильний час на 1 пристрої: e2e.').waitFor();
    await page.getByRole('row', { name: /e2e.*поспішає на 10 хв.*Комірник 1.*1/ }).waitFor();
    await logout();
  });

  await step('наклейки: товар «у коробці», друк унікальних QR, прийняття, вивантаження й повернення з телефона, вікно історії', async () => {
    await login(stack.users.zav!);
    await nav('Товари');
    await page.getByRole('button', { name: 'Новий товар' }).click();
    const dlg = page.getByRole('dialog');
    await dlg.getByLabel('Артикул (SKU)').fill('E2E-BOX');
    await dlg.getByLabel('Назва').fill('Фарба в коробках');
    await dlg.getByLabel('Тип зберігання').selectOption('box');
    await dlg.getByRole('button', { name: 'Зберегти' }).click();
    await page.getByRole('link', { name: 'E2E-BOX' }).click();
    await dlg.getByText('Надруковано й ще не прийнято: 0').waitFor();
    await dlg.getByLabel('Скільки надрукувати').fill('3');
    const [dl] = await Promise.all([page.waitForEvent('download'), dlg.getByRole('button', { name: 'Надрукувати наклейки' }).click()]);
    const pdf = await PDFDocument.load(readFileSync(await dl.path()));
    expectEq(pdf.getPageCount(), 1, 'сторінок PDF наклейок');
    await dlg.getByText('Надруковано й ще не прийнято: 3 · на складі: 0').waitFor();
    await dlg.getByRole('button', { name: 'Закрити' }).click();
    const labels = q(`select string_agg(u.label, ',' order by u.label) from unit_labels u join products p on p.id = u.product_id where p.sku = 'E2E-BOX' and u.kind = 'box'`).split(',');
    expectEq(labels.length, 3, 'наклейок у базі');

    // Телефон: перше сканування коробки (перерахували — 12 шт) і полиця; потім вивантаження.
    const user = stack.users.kom1!;
    const move = (from: string | null, to: string | null, qty: number, unit: string, reason: string | null = null) => ({
      id: crypto.randomUUID(), product_id: productId('E2E-BOX'), from_bin_id: binId(from), to_bin_id: binId(to), qty_base: qty, document_id: null,
      reason, reverses_movement_id: null, user_id: user.id, device_seq: ++e2eDeviceSeq, created_at_device: new Date().toISOString(), unit_code: unit,
    });
    const res = await pushBatch(
      [
        move(null, 'A-01-1-1', 12, labels[0]!), move(null, 'A-01-1-1', 7, labels[1]!), move('A-01-1-1', null, 12, labels[0]!, 'unit_shipped'),
        move(null, 'A-01-1-1', 5, labels[1]!), move(null, 'A-01-1-2', 4, labels[2]!, 'unit_returned'),
        move(null, 'A-01-1-2', 10, labels[0]!, 'unit_returned'), move('A-01-1-2', null, 10, labels[0]!, 'unit_shipped'),
      ],
      [],
    );
    expectEq(res.map((r) => r.status).join(','), 'accepted,accepted,accepted,rejected,rejected,accepted,accepted', 'результати пакета');
    if (!/unit_already_received/.test(res[3]!.error ?? '')) throw new Error(`повторне прийняття: ${res[3]!.error}`);
    if (!/unit_not_shipped/.test(res[4]!.error ?? '')) throw new Error(`повернення не вивантаженої: ${res[4]!.error}`);
    expectEq(q(`select coalesce(sum(qty), 0) from stock_balances where product_id = '${productId('E2E-BOX')}'`), '7', 'залишок E2E-BOX');

    await nav('Надходження і вивантаження');
    await page.getByLabel('Склад', { exact: true }).selectOption({ label: 'K1 · Склад Київ' });
    await page.getByLabel('Артикул, назва або код наклейки').fill('e2e-box');
    await page.getByRole('heading', { name: 'Надходження (3)' }).waitFor();
    await page.getByRole('heading', { name: 'Вивантаження (2)' }).waitFor();
    await page.getByRole('row', { name: new RegExp(`E2E-BOX.*10 шт.*${labels[0]} \\(коробка\\).*A-01-1-2.*повернення`) }).waitFor();
    await page.getByRole('row', { name: new RegExp(`E2E-BOX.*12 шт.*${labels[0]} \\(коробка\\).*A-01-1-1.*вивантажено.*Комірник 1`) }).waitFor();
    // Автооновлення: сторінка відкрита, комірник приймає третю коробку — рядок з'являється без перезавантаження.
    await page.getByText(/^Автооновлення · \d/).waitFor();
    const late = await pushBatch([move(null, 'A-01-1-1', 3, labels[2]!)], []);
    expectEq(late.map((r) => r.status).join(','), 'accepted', 'пізнє прийняття');
    await page.getByRole('heading', { name: 'Надходження (4)' }).waitFor({ timeout: 40_000 });
    await page.getByRole('row', { name: new RegExp(`E2E-BOX.*3 шт.*${labels[2]} \\(коробка\\)`) }).waitFor();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${String(stepNo).padStart(2, '0')}-history.png`), fullPage: true });
    await logout();
  });

  await step('етикетки за списком артикулів: артикул → кількість підряд, вставка з Excel, один PDF', async () => {
    await login(stack.users.zav!);
    await nav('Етикетки');
    await page.getByLabel('Формат самоклейок').selectOption('a4-3x8');
    const box = page.getByRole('region', { name: 'Друк за артикулами' });
    const sku = box.getByLabel('Артикул', { exact: true });
    const enter = async (code: string, qty: string) => {
      await sku.fill(code);
      await sku.press('Enter');
      const qtyInput = box.getByLabel('Кількість', { exact: true });
      await qtyInput.fill(qty);
      await qtyInput.press('Enter');
      await expectFocused(sku);
    };
    await enter('e2e-box', '4');
    await sku.fill('НЕМАЄ-ТАКОГО');
    await sku.press('Enter');
    await box.getByText('Артикул «НЕМАЄ-ТАКОГО» не знайдено').waitFor();
    await enter('GLV-WORK', '2');
    await enter('E2E-BOX', '1');
    await sku.evaluate((el: Element, text: string) => {
      const dt = new DataTransfer();
      dt.setData('text', text);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, 'LAMP-E27\t20\nCBL-3x1.5\n');
    await box.getByText('без кількості (додано по 1): 1').waitFor();
    const list = box.getByRole('table', { name: 'Список до друку' });
    await list.getByRole('row', { name: /E2E-BOX.*наклейки на коробки/ }).waitFor();
    await list.getByRole('row', { name: /GLV-WORK.*етикетка товару/ }).waitFor();
    expectEq(await list.getByLabel('Кількість E2E-BOX').inputValue(), '5', 'повторний артикул додано до рядка');
    await box.getByText('товарів: 4, етикеток: 28').waitFor();
    const [dl] = await Promise.all([page.waitForEvent('download'), box.getByRole('button', { name: 'PDF за списком' }).click()]);
    const pdf = await PDFDocument.load(readFileSync(await dl.path()));
    expectEq(pdf.getPageCount(), 2, 'сторінок PDF (28 етикеток по 24 на аркуші)');
    await box.getByText('PDF готовий: 28 етикеток. Створено 5 унікальних наклейок').waitFor();
    expectEq(q(`select count(*) from unit_labels u join products p on p.id = u.product_id where p.sku = 'E2E-BOX'`), '8', 'наклейок E2E-BOX у базі');
    expectEq(q(`select count(*) from unit_labels u join products p on p.id = u.product_id where p.sku in ('GLV-WORK', 'LAMP-E27', 'CBL-3x1.5')`), '0', 'без типу — лише етикетки товару');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${String(stepNo).padStart(2, '0')}-sku-batch.png`), fullPage: true });
    await logout();
  });

  await step('версії застосунку: власник публікує обов’язкову, пристрій зі старою версією позначено', async () => {
    q(`update devices set app_platform = 'android', app_version_code = 3, app_version_name = '0.1.0' where id = '${e2eDevice}'`);
    await login(stack.users.zav!);
    await nav('Пристрої');
    await page.getByText('Жодної версії ще не опубліковано.').waitFor();
    if (await page.getByRole('button', { name: 'Опублікувати' }).count()) throw new Error('завідувач бачить публікацію версій');
    await logout();

    await login(stack.users.owner!);
    await nav('Пристрої');
    const form = page.getByRole('form', { name: 'Нова версія' });
    await form.getByLabel('або посилання на APK').fill('https://example.test/wms-sklad-0.2.0-5.apk');
    await form.getByLabel('Номер збирання').fill('5');
    await form.getByLabel('Версія', { exact: true }).fill('0.2.0');
    await form.getByLabel('Що нового').fill('Пошук товару');
    await form.getByLabel(/Обов’язкова/).check();
    await form.getByRole('button', { name: 'Опублікувати' }).click();
    await page.getByText(/Опубліковано Android 0\.2\.0 \(5\)/).waitFor();
    await page.getByRole('row', { name: /e2e.*Android 0\.1\.0 \(3\) · застаріла/ }).waitFor();
    // Той самий номер удруге — відмова ще до запиту.
    await form.getByLabel('або посилання на APK').fill('https://example.test/again.apk');
    await form.getByLabel('Номер збирання').fill('5');
    await form.getByRole('button', { name: 'Опублікувати' }).click();
    await page.getByText('Збирання 5 для Android уже опубліковане.').waitFor();
    // Зняти «обов’язкова» — пристрій лише «є новіша».
    await page.getByLabel('Обов’язкова: 0.2.0 (5)').click();
    await page.getByRole('row', { name: /e2e.*Android 0\.1\.0 \(3\) · є новіша/ }).waitFor();
    expectEq(q(`select version_code || '|' || required from app_releases`), '5|false', 'версія в базі');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${String(stepNo).padStart(2, '0')}-releases.png`), fullPage: true });
    await logout();
  });

  await step('власник: новий обліковий запис, скидання пароля, вимкнення', async () => {
    await login(stack.users.owner!);
    await nav('Користувачі');
    await page.getByRole('cell', { name: 'owner@wms.test' }).waitFor();
    await page.getByRole('button', { name: 'Новий користувач' }).click();
    const dlg = page.getByRole('dialog');
    await dlg.getByLabel('Ім’я').fill('Комірник 3');
    await dlg.getByLabel('Email (логін)').fill('kom3@wms.test');
    await dlg.getByLabel('Роль нового користувача на складі K1').selectOption('storekeeper');
    await dlg.getByRole('button', { name: 'Створити' }).click();
    const first = await page.locator('.password').innerText();
    expectEq(first.length, 12, 'довжина згенерованого пароля');
    expectEq(first, stack.passwordOf('kom3@wms.test'), 'пароль у Auth');
    expectEq(q(`select p.full_name || '|' || uw.role from profiles p join user_warehouses uw using (user_id) join auth.users u on u.id = p.user_id where u.email = 'kom3@wms.test'`), 'Комірник 3|storekeeper', 'профіль і роль');
    await page.getByRole('row', { name: /Комірник 3/ }).getByText('ще не входив').waitFor();

    // Друге створення з тим самим email: зрозуміла відмова, нічого не дублюється.
    await page.getByRole('button', { name: 'Новий користувач' }).click();
    await dlg.getByLabel('Ім’я').fill('Двійник');
    await dlg.getByLabel('Email (логін)').fill('kom3@wms.test');
    expectHttpErrors++;
    await dlg.getByRole('button', { name: 'Створити' }).click();
    await dlg.getByText('Користувач з таким email уже існує').waitFor();
    await dlg.getByRole('button', { name: 'Скасувати' }).click();
    expectEq(q(`select count(*) from auth.users where email = 'kom3@wms.test'`), '1', 'облікових записів kom3');

    await page.getByRole('row', { name: /Комірник 3/ }).getByRole('button', { name: 'Скинути пароль' }).click();
    await page.getByText('Новий пароль для').waitFor();
    const second = await page.locator('.password').innerText();
    if (second === first) throw new Error('пароль не змінився');
    expectEq(second, stack.passwordOf('kom3@wms.test'), 'новий пароль у Auth');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${String(stepNo).padStart(2, '0')}-users.png`) });
    expectEq(q(`select must_change_password from profiles where full_name = 'Комірник 3'`), 't', 'пароль від власника — тимчасовий');
    await logout();

    // Перший вхід із виданим паролем: лише сторінка зміни пароля, потім — свій пароль.
    await login({ id: '', email: 'kom3@wms.test' }, second);
    await page.getByText('Пароль видав власник').waitFor();
    const form = page.getByRole('form', { name: 'Зміна пароля' });
    await form.getByLabel('Поточний пароль').fill('не той');
    await form.getByLabel('Новий пароль', { exact: true }).fill('Kom3-own-pass');
    await form.getByLabel('Новий пароль ще раз').fill('Kom3-own-pass');
    expectHttpErrors++;
    await form.getByRole('button', { name: 'Змінити пароль' }).click();
    await form.getByText('Поточний пароль невірний').waitFor();
    await form.getByLabel('Поточний пароль').fill(second);
    await form.getByRole('button', { name: 'Змінити пароль' }).click();
    await page.getByText('Веб-адмінка доступна власнику').waitFor();
    expectEq(stack.passwordOf('kom3@wms.test'), 'Kom3-own-pass', 'новий пароль у Auth');
    expectEq(q(`select must_change_password from profiles where full_name = 'Комірник 3'`), 'f', 'позначку знято');
    await logout();
    await login(stack.users.owner!);
    await nav('Користувачі');

    await page.getByLabel('Активний: Комірник 3').click();
    for (let i = 0; i < 30 && q(`select is_active from profiles where full_name = 'Комірник 3'`) !== 'f'; i++) await page.waitForTimeout(100);
    expectEq(q(`select is_active from profiles where full_name = 'Комірник 3'`), 'f', 'профіль вимкнено');
    await logout();

    expectHttpErrors++;
    await login({ id: '', email: 'kom3@wms.test' }, 'Kom3-own-pass');
    await page.getByText('Обліковий запис вимкнено').waitFor();

    // Власник забув свій пароль: «Забули поточний пароль?» генерує новий і підставляє його в «Поточний пароль».
    await login(stack.users.owner!);
    await page.getByRole('navigation').getByRole('link', { name: 'Змінити пароль' }).click();
    const own = page.getByRole('form', { name: 'Зміна пароля' });
    await own.getByRole('button', { name: 'Забули поточний пароль?' }).click();
    await own.getByText(/^Новий пароль: /).waitFor();
    const generatedPass = stack.passwordOf(stack.users.owner!.email)!;
    if (generatedPass === STACK_PASSWORD) throw new Error('пароль власника не змінився');
    expectEq(await own.getByLabel('Поточний пароль').inputValue(), generatedPass, 'новий пароль підставлено як поточний');
    expectEq(q(`select must_change_password from profiles where user_id = '${stack.users.owner!.id}'`), 'f', 'собі — без позначки');
    await own.getByLabel('Новий пароль', { exact: true }).fill('Owner-own-pass');
    await own.getByLabel('Новий пароль ще раз').fill('Owner-own-pass');
    await own.getByRole('button', { name: 'Змінити пароль' }).click();
    await own.getByText('Пароль змінено.').waitFor();
    expectEq(stack.passwordOf(stack.users.owner!.email), 'Owner-own-pass', 'свій пароль власника в Auth');
  });

  if (problems.length) throw new Error(`Помилки в браузері:\n${problems.join('\n')}`);
  console.log(`Усі ${stepNo} кроків пройдено.`);
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  if (problems.length) console.error(problems.join('\n'));
  process.exitCode = 1;
} finally {
  await browser.close();
  web.close();
  await stack.stop();
}
