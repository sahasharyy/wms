// Тестові користувачі для етапу 1: два комірники, завідувач, власник — усі на складі K1.
//
//   SUPABASE_URL=… SUPABASE_SECRET_KEY=… node scripts/create-test-users.ts [--warehouse K1] [--domain wms.test]
//
// Через Admin API з email_confirm: true — лист підтвердження не надсилається і не потрібен,
// тож вимикати підтвердження email у налаштуваннях проєкту не обов'язково.
// Пароль: TEST_USERS_PASSWORD або згенерований (виводиться один раз). Повторний запуск
// не створює дублікатів, а лише досинхронізує ролі; паролі наявних користувачів не змінює.
// SUPABASE_SECRET_KEY — ключ service role / secret: лише на машині розробника, ніколи в застосунку.
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { createClient, type User } from '@supabase/supabase-js';

const { values: args } = parseArgs({
  options: {
    warehouse: { type: 'string', default: 'K1' },
    domain: { type: 'string', default: 'wms.test' },
  },
});

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SECRET_KEY;
if (!url || !key) {
  console.error('Задайте SUPABASE_URL і SUPABASE_SECRET_KEY');
  process.exit(1);
}

type WarehouseRole = 'storekeeper' | 'warehouse_manager';
const USERS: Array<{ login: string; name: string; role: WarehouseRole; owner?: boolean }> = [
  { login: 'kom1', name: 'Комірник 1', role: 'storekeeper' },
  { login: 'kom2', name: 'Комірник 2', role: 'storekeeper' },
  { login: 'zav', name: 'Завідувач складу', role: 'warehouse_manager' },
  { login: 'owner', name: 'Власник', role: 'warehouse_manager', owner: true },
];

const generated = !process.env.TEST_USERS_PASSWORD;
const password = process.env.TEST_USERS_PASSWORD ?? randomBytes(9).toString('base64url');

const sb = createClient<any>(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

async function findUserByEmail(email: string): Promise<User | undefined> {
  for (let page = 1; ; page++) {
    const { data, error } = await sb.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    const hit = data.users.find((u) => u.email?.toLowerCase() === email);
    if (hit || data.users.length < 200) return hit;
  }
}

const { data: wh, error: whError } = await sb.from('warehouses').select('id, code').eq('code', args.warehouse!.toUpperCase()).maybeSingle<{
  id: string;
  code: string;
}>();
if (whError || !wh) {
  console.error(`Склад ${args.warehouse} не знайдено. Спершу виконайте supabase/seed.sql.`, whError?.message ?? '');
  process.exit(1);
}

const rows: string[] = [];
for (const u of USERS) {
  const email = `${u.login}@${args.domain}`.toLowerCase();
  let user = await findUserByEmail(email);
  let created = false;
  if (!user) {
    const { data, error } = await sb.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: u.name },
    });
    if (error) throw new Error(`${email}: ${error.message}`);
    user = data.user;
    created = true;
  }
  // Профіль створив тригер create_profile; власнику — глобальна роль.
  const { error: pErr } = await sb
    .from('profiles')
    .update({ full_name: u.name, global_role: u.owner ? 'owner' : null, is_active: true })
    .eq('user_id', user.id);
  if (pErr) throw new Error(`${email} profile: ${pErr.message}`);
  const { error: wErr } = await sb
    .from('user_warehouses')
    .upsert({ user_id: user.id, warehouse_id: wh.id, role: u.role }, { onConflict: 'user_id,warehouse_id' });
  if (wErr) throw new Error(`${email} user_warehouses: ${wErr.message}`);
  rows.push(`${email.padEnd(24)} ${u.role.padEnd(18)} ${u.owner ? 'owner ' : '      '}${created ? 'створено' : 'вже був'}`);
}

console.log(`Склад ${wh.code}:`);
console.log(rows.join('\n'));
if (generated) console.log(`\nПароль для нових користувачів: ${password}\n(збережіть його — більше не буде показано)`);
