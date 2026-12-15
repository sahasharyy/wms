// Edge Function admin-users проти справжніх Postgres + PostgREST із RLS і заглушки Auth стенду.
import { createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STACK_PASSWORD, startStack, type Stack } from './stack.ts';

let stack: Stack;
let ownerJwt: string;

beforeAll(async () => {
  stack = await startStack({ port: 54341, pgPort: 54349, restPort: 54350 });
  ownerJwt = await login('owner@wms.test', STACK_PASSWORD).then((s) => s!.access_token);
}, 60_000);
afterAll(() => stack?.stop());

async function login(email: string, password: string) {
  const sb = createClient(stack.url, 'anon-key', { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  return error ? null : data.session;
}

async function call(jwt: string | null, body: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${stack.url}/functions/v1/admin-users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: 'anon-key', ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const k1 = () => stack.sql(`select id from public.warehouses where code = 'K1'`).trim();
const rows = (q: string) => stack.sql(q).trim();

describe('admin-users', () => {
  it('лише активний власник: без входу 401, менеджер і комірник — 403', async () => {
    expect((await call(null, { action: 'list' })).status).toBe(401);
    expect((await call('garbage', { action: 'list' })).status).toBe(401);
    for (const who of ['sales', 'zav', 'kom1'] as const) {
      const r = await call(stack.token(stack.users[who]!), { action: 'list' });
      expect(r).toEqual({ status: 403, body: { error: 'forbidden', message: expect.any(String) } });
    }
    const r = await call(ownerJwt, { action: 'list' });
    expect(r.status).toBe(200);
    expect(r.body.users.map((u: { email: string }) => u.email).sort()).toEqual(['kom1@wms.test', 'owner@wms.test', 'sales@wms.test', 'zav@wms.test']);
  });

  it('створення: згенерований пароль, профіль з ім’ям, роль на складі, вхід і RLS', async () => {
    const r = await call(ownerJwt, { action: 'create', email: 'Kom3@wms.test', full_name: 'Комірник 3', warehouses: [{ warehouse_id: k1(), role: 'storekeeper' }] });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ email: 'kom3@wms.test', generated: true });
    expect(r.body.password).toHaveLength(12);
    const id = r.body.user_id;
    expect(rows(`select full_name || '|' || coalesce(global_role::text, '-') || '|' || is_active from public.profiles where user_id = '${id}'`)).toBe('Комірник 3|-|true');
    expect(rows(`select role from public.user_warehouses where user_id = '${id}'`)).toBe('storekeeper');
    // Пароль видав власник — після входу треба замінити своїм.
    expect(rows(`select must_change_password from public.profiles where user_id = '${id}'`)).toBe('t');

    const s = await login('kom3@wms.test', r.body.password);
    expect(s).not.toBeNull();
    const sb = createClient(stack.url, 'anon-key', { global: { headers: { Authorization: `Bearer ${s!.access_token}` } }, auth: { persistSession: false } });
    const { data } = await sb.from('bins').select('id').eq('warehouse_id', k1());
    expect(data!.length).toBeGreaterThan(0);
    // Позначку знімає лише сам користувач і лише свою; чужий профіль не змінюється.
    expect((await sb.rpc('password_changed')).error).toBeNull();
    expect(rows(`select must_change_password from public.profiles where user_id = '${id}'`)).toBe('f');
    expect((await sb.from('profiles').update({ must_change_password: false }).eq('user_id', id).select('user_id')).data).toEqual([]);
  });

  it('той самий email — 409, нічого не створено', async () => {
    const before = rows('select count(*) from public.profiles');
    const r = await call(ownerJwt, { action: 'create', email: 'kom3@wms.test', full_name: 'Двійник' });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('email_taken');
    expect(rows('select count(*) from public.profiles')).toBe(before);
  });

  it('неіснуючий склад — 400, обліковий запис відкочено', async () => {
    const r = await call(ownerJwt, {
      action: 'create',
      email: 'ghost@wms.test',
      full_name: 'Привид',
      warehouses: [{ warehouse_id: '00000000-0000-4000-8000-000000000000', role: 'storekeeper' }],
    });
    expect(r.status).toBe(400);
    expect(stack.passwordOf('ghost@wms.test')).toBeUndefined();
    expect(rows(`select count(*) from auth.users where email = 'ghost@wms.test'`)).toBe('0');
    // Повторна спроба з тим самим email тепер проходить.
    const again = await call(ownerJwt, { action: 'create', email: 'ghost@wms.test', full_name: 'Привид', global_role: 'sales_manager', password: 'Ghost-pass-1' });
    expect(again.status).toBe(200);
    expect(again.body.generated).toBe(false);
    expect(rows(`select global_role from public.profiles where user_id = '${again.body.user_id}'`)).toBe('sales_manager');
  });

  it('скидання пароля: старий більше не діє', async () => {
    const id = rows(`select id from auth.users where email = 'kom3@wms.test'`);
    const old = stack.passwordOf('kom3@wms.test')!;
    const r = await call(ownerJwt, { action: 'reset_password', user_id: id, password: 'New-pass-123' });
    expect(r).toEqual({ status: 200, body: { user_id: id, password: 'New-pass-123', generated: false } });
    expect(await login('kom3@wms.test', old)).toBeNull();
    expect(await login('kom3@wms.test', 'New-pass-123')).not.toBeNull();
    expect(rows(`select must_change_password from public.profiles where user_id = '${id}'`)).toBe('t');
    expect((await call(ownerJwt, { action: 'reset_password', user_id: id, password: '1234' })).body.error).toBe('weak_password');
    expect((await call(ownerJwt, { action: 'reset_password', user_id: '00000000-0000-4000-8000-000000000000' })).status).toBe(404);
  });

  it('вимкнення: вхід заблоковано, чинний JWT уже нічого не читає; ввімкнення повертає доступ', async () => {
    const id = rows(`select id from auth.users where email = 'kom3@wms.test'`);
    const s = await login('kom3@wms.test', 'New-pass-123');
    const sb = createClient(stack.url, 'anon-key', { global: { headers: { Authorization: `Bearer ${s!.access_token}` } }, auth: { persistSession: false } });

    expect((await call(ownerJwt, { action: 'set_active', user_id: id, active: false })).status).toBe(200);
    expect(rows(`select is_active from public.profiles where user_id = '${id}'`)).toBe('f');
    expect(await login('kom3@wms.test', 'New-pass-123')).toBeNull();
    const { data } = await sb.from('bins').select('id').eq('warehouse_id', k1());
    expect(data).toEqual([]);
    expect((await call(ownerJwt, { action: 'list' })).body.users.find((u: { id: string }) => u.id === id).banned).toBe(true);

    expect((await call(ownerJwt, { action: 'set_active', user_id: id, active: true })).status).toBe(200);
    expect(await login('kom3@wms.test', 'New-pass-123')).not.toBeNull();
  });

  it('власник не вимикає сам себе', async () => {
    const r = await call(ownerJwt, { action: 'set_active', user_id: stack.users.owner!.id, active: false });
    expect(r.body.error).toBe('self_change');
    expect(await login('owner@wms.test', STACK_PASSWORD)).not.toBeNull();
  });

  it('вимкнений власник утрачає право керувати обліковими записами', async () => {
    const r = await call(ownerJwt, { action: 'create', email: 'owner2@wms.test', full_name: 'Власник 2', global_role: 'owner', password: 'Owner2-pass' });
    const owner2 = (await login('owner2@wms.test', 'Owner2-pass'))!.access_token;
    expect((await call(owner2, { action: 'list' })).status).toBe(200);
    await call(ownerJwt, { action: 'set_active', user_id: r.body.user_id, active: false });
    expect((await call(owner2, { action: 'list' })).status).toBe(403);
  });

  it('CORS: preflight і заголовки відповіді', async () => {
    const res = await fetch(`${stack.url}/functions/v1/admin-users`, { method: 'OPTIONS', headers: { Origin: 'http://localhost:3100' } });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-headers')).toContain('authorization');
    expect((await fetch(`${stack.url}/functions/v1/admin-users`)).status).toBe(405);
  });

  it('власник, що забув пароль, скидає його собі: новий діє, позначки зміни немає', async () => {
    const me = stack.users.owner!;
    const r = await call(ownerJwt, { action: 'reset_password', user_id: me.id });
    expect(r.status).toBe(200);
    expect(r.body.generated).toBe(true);
    expect(await login(me.email, r.body.password)).not.toBeNull();
    expect(rows(`select must_change_password from public.profiles where user_id = '${me.id}'`)).toBe('f');
  });
});
