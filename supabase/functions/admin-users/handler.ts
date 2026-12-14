// Керування обліковими записами для веб-адмінки: створення, скидання пароля, вимкнення.
//
// Admin API Supabase Auth потребує секретного ключа, якому не місце в браузері, тому ці дії
// виконує серверна функція. Вона приймає JWT користувача, сама перевіряє, що це активний
// власник, і лише тоді діє від імені service_role. Ролі на складах адмінка й далі пише
// напряму в таблиці (їх охороняє RLS); тут вони призначаються лише разом зі створенням,
// щоб новий обліковий запис не з'являвся без доступу.
//
// Файл не залежить від Deno: його запускає index.ts в Edge Runtime і тести в Node проти
// локального стенду (tests/stack). Пароль повертається у відповіді один раз і ніде не логується.
import { createClient, type SupabaseClient, type User } from '@supabase/supabase-js';

export type GlobalRole = 'owner' | 'sales_manager';
export type WarehouseRole = 'storekeeper' | 'warehouse_manager';

export type AdminUsersRequest =
  | { action: 'list' }
  | {
      action: 'create';
      email: string;
      full_name: string;
      password?: string;
      global_role?: GlobalRole | null;
      warehouses?: Array<{ warehouse_id: string; role: WarehouseRole }>;
    }
  | { action: 'reset_password'; user_id: string; password?: string }
  | { action: 'set_active'; user_id: string; active: boolean };

export interface AccountInfo {
  id: string;
  email: string;
  created_at: string;
  last_sign_in_at: string | null;
  banned: boolean;
}

export type AdminUsersErrorCode =
  | 'not_authenticated'
  | 'forbidden'
  | 'bad_request'
  | 'email_taken'
  | 'weak_password'
  | 'user_not_found'
  | 'self_change'
  | 'server_error';

export interface HandlerConfig {
  /** URL проєкту Supabase, видимий з функції. */
  url: string;
  /** Ключ service_role / secret key. */
  serviceKey: string;
  /** Звідки дозволені запити з браузера; без списку — з будь-якого походження (доступ все одно лише за JWT власника). */
  allowedOrigins?: string[];
}

export const MIN_PASSWORD_LENGTH = 8;
const MAX_ROLES = 50;
// Без 0/O, 1/l/I: пароль диктують або переписують з екрана.
const PASSWORD_ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// Бан у Supabase Auth задається тривалістю; 100 років — фактично назавжди, до явного ввімкнення.
const BAN_FOREVER = '876000h';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Без parameter properties: файл запускається й через type stripping у Node.
class HttpError extends Error {
  readonly status: number;
  readonly code: AdminUsersErrorCode;
  constructor(status: number, code: AdminUsersErrorCode, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Випадковий пароль без схожих символів; рівномірний розподіл через відкидання зайвих байтів. */
export function generatePassword(length = 12): string {
  const limit = 256 - (256 % PASSWORD_ALPHABET.length);
  let out = '';
  while (out.length < length) {
    const bytes = crypto.getRandomValues(new Uint8Array(length * 2));
    for (const b of bytes) {
      if (b < limit && out.length < length) out += PASSWORD_ALPHABET[b % PASSWORD_ALPHABET.length];
    }
  }
  return out;
}

function str(v: unknown, field: string): string {
  if (typeof v !== 'string') throw new HttpError(400, 'bad_request', `Поле ${field} має бути рядком`);
  return v.trim();
}

function uuid(v: unknown, field: string): string {
  const s = str(v, field);
  if (!UUID_RE.test(s)) throw new HttpError(400, 'bad_request', `Поле ${field} має бути UUID`);
  return s.toLowerCase();
}

function password(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new HttpError(400, 'bad_request', 'Пароль має бути рядком');
  if (v.length < MIN_PASSWORD_LENGTH) throw new HttpError(400, 'weak_password', `Пароль має містити щонайменше ${MIN_PASSWORD_LENGTH} символів`);
  if (v.length > 72) throw new HttpError(400, 'weak_password', 'Пароль довший за 72 символи');
  return v;
}

/** Перевіряє тіло запиту й нормалізує його; помилка — HttpError 400. */
export function parseRequest(body: unknown): AdminUsersRequest {
  if (!body || typeof body !== 'object') throw new HttpError(400, 'bad_request', 'Очікується JSON-об’єкт');
  const b = body as Record<string, unknown>;
  switch (b.action) {
    case 'list':
      return { action: 'list' };
    case 'create': {
      const email = str(b.email, 'email').toLowerCase();
      if (!EMAIL_RE.test(email)) throw new HttpError(400, 'bad_request', 'Некоректний email');
      const full_name = str(b.full_name, 'full_name');
      if (!full_name) throw new HttpError(400, 'bad_request', 'Ім’я не може бути порожнім');
      if (full_name.length > 120) throw new HttpError(400, 'bad_request', 'Ім’я задовге');
      const global_role = b.global_role ?? null;
      if (global_role !== null && global_role !== 'owner' && global_role !== 'sales_manager') {
        throw new HttpError(400, 'bad_request', 'Невідома глобальна роль');
      }
      const raw = b.warehouses ?? [];
      if (!Array.isArray(raw) || raw.length > MAX_ROLES) throw new HttpError(400, 'bad_request', 'warehouses має бути списком');
      const seen = new Set<string>();
      const warehouses = raw.map((r: unknown, i) => {
        const o = (r ?? {}) as Record<string, unknown>;
        const warehouse_id = uuid(o.warehouse_id, `warehouses[${i}].warehouse_id`);
        if (o.role !== 'storekeeper' && o.role !== 'warehouse_manager') throw new HttpError(400, 'bad_request', 'Невідома роль на складі');
        if (seen.has(warehouse_id)) throw new HttpError(400, 'bad_request', 'Склад повторюється');
        seen.add(warehouse_id);
        return { warehouse_id, role: o.role as WarehouseRole };
      });
      return { action: 'create', email, full_name, password: password(b.password), global_role, warehouses };
    }
    case 'reset_password':
      return { action: 'reset_password', user_id: uuid(b.user_id, 'user_id'), password: password(b.password) };
    case 'set_active':
      if (typeof b.active !== 'boolean') throw new HttpError(400, 'bad_request', 'Поле active має бути true або false');
      return { action: 'set_active', user_id: uuid(b.user_id, 'user_id'), active: b.active };
    default:
      throw new HttpError(400, 'bad_request', 'Невідома дія');
  }
}

function accountInfo(u: User): AccountInfo {
  const bannedUntil = (u as User & { banned_until?: string | null }).banned_until;
  return {
    id: u.id,
    email: u.email ?? '',
    created_at: u.created_at,
    last_sign_in_at: u.last_sign_in_at ?? null,
    banned: !!bannedUntil && Date.parse(bannedUntil) > Date.now(),
  };
}

function authFailure(e: { status?: number; code?: string; message?: string }, fallback: string): HttpError {
  if (e.code === 'email_exists' || e.code === 'user_already_exists') return new HttpError(409, 'email_taken', 'Користувач з таким email уже існує');
  if (e.code === 'weak_password') return new HttpError(400, 'weak_password', 'Пароль не відповідає вимогам проєкту Supabase');
  if (e.code === 'user_not_found' || e.status === 404) return new HttpError(404, 'user_not_found', 'Користувача не знайдено');
  return new HttpError(500, 'server_error', `${fallback}: ${e.message ?? 'невідома помилка'}`);
}

async function requireOwner(admin: SupabaseClient, authorization: string | null): Promise<User> {
  const jwt = (authorization ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!jwt) throw new HttpError(401, 'not_authenticated', 'Потрібен вхід');
  const { data, error } = await admin.auth.getUser(jwt);
  if (error || !data.user) throw new HttpError(401, 'not_authenticated', 'Сесія недійсна, увійдіть знову');
  const { data: profile, error: pErr } = await admin.from('profiles').select('global_role, is_active').eq('user_id', data.user.id).maybeSingle();
  if (pErr) throw new HttpError(500, 'server_error', pErr.message);
  if (!profile || !profile.is_active || profile.global_role !== 'owner') throw new HttpError(403, 'forbidden', 'Керувати обліковими записами може лише власник');
  return data.user;
}

async function listAccounts(admin: SupabaseClient): Promise<AccountInfo[]> {
  const out: AccountInfo[] = [];
  const perPage = 200;
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage });
    if (error) throw authFailure(error, 'Не вдалося отримати список');
    out.push(...data.users.map(accountInfo));
    if (data.users.length < perPage) break;
  }
  return out;
}

async function createAccount(admin: SupabaseClient, req: Extract<AdminUsersRequest, { action: 'create' }>) {
  const generated = !req.password;
  const pass = req.password ?? generatePassword();
  const { data, error } = await admin.auth.admin.createUser({
    email: req.email,
    password: pass,
    email_confirm: true,
    user_metadata: { full_name: req.full_name },
  });
  if (error || !data.user) throw authFailure(error ?? {}, 'Не вдалося створити користувача');
  const id = data.user.id;
  try {
    // Профіль уже створив тригер create_profile; ім'я — з user_metadata, роль — тут.
    // Пароль видав власник — тимчасовий: після першого входу користувач задає свій.
    const { error: pErr } = await admin
      .from('profiles')
      .update({ full_name: req.full_name, global_role: req.global_role ?? null, is_active: true, must_change_password: true })
      .eq('user_id', id);
    if (pErr) throw new HttpError(500, 'server_error', pErr.message);
    if (req.warehouses?.length) {
      const { error: rErr } = await admin.from('user_warehouses').insert(req.warehouses.map((w) => ({ user_id: id, ...w })));
      if (rErr) throw new HttpError(rErr.code === '23503' ? 400 : 500, rErr.code === '23503' ? 'bad_request' : 'server_error', rErr.code === '23503' ? 'Склад не знайдено' : rErr.message);
    }
  } catch (e) {
    // Без ролей обліковий запис лише заважав би повторній спробі з тим самим email.
    await admin.auth.admin.deleteUser(id);
    throw e;
  }
  return { user_id: id, email: req.email, password: pass, generated };
}

async function resetPassword(admin: SupabaseClient, caller: User, req: Extract<AdminUsersRequest, { action: 'reset_password' }>) {
  const generated = !req.password;
  const pass = req.password ?? generatePassword();
  const { error } = await admin.auth.admin.updateUserById(req.user_id, { password: pass });
  if (error) throw authFailure(error, 'Не вдалося змінити пароль');
  // Новий пароль знає власник — після входу користувач має замінити його своїм.
  // Власник, що забув свій пароль, скидає його собі сам: пароль бачить лише він, тож без позначки
  // (з нею адмінка пустила б тільки на сторінку зміни пароля — і закрила б вікно з новим паролем).
  if (req.user_id !== caller.id) {
    const { error: pErr } = await admin.from('profiles').update({ must_change_password: true }).eq('user_id', req.user_id);
    if (pErr) throw new HttpError(500, 'server_error', pErr.message);
  }
  return { user_id: req.user_id, password: pass, generated };
}

async function setActive(admin: SupabaseClient, caller: User, req: Extract<AdminUsersRequest, { action: 'set_active' }>) {
  if (req.user_id === caller.id) throw new HttpError(400, 'self_change', 'Власний обліковий запис вимикає інший власник');
  // Спершу Auth: якщо бан не вдасться, профіль лишиться як був.
  const { error } = await admin.auth.admin.updateUserById(req.user_id, { ban_duration: req.active ? 'none' : BAN_FOREVER });
  if (error) throw authFailure(error, 'Не вдалося змінити стан облікового запису');
  // is_active вимикає доступ у RLS одразу, навіть для ще чинного JWT; бан не дає оновити сесію.
  const { data, error: pErr } = await admin.from('profiles').update({ is_active: req.active }).eq('user_id', req.user_id).select('user_id');
  if (pErr) throw new HttpError(500, 'server_error', pErr.message);
  if (!data?.length) throw new HttpError(404, 'user_not_found', 'Профіль не знайдено');
  return { user_id: req.user_id, active: req.active };
}

function corsHeaders(origin: string | null, allowed?: string[]): Record<string, string> {
  const allow = !allowed?.length ? '*' : origin && allowed.includes(origin) ? origin : allowed[0]!;
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

/** Створює обробник HTTP-запитів функції admin-users. */
export function createHandler(config: HandlerConfig): (req: Request) => Promise<Response> {
  const admin = createClient(config.url, config.serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  return async (req) => {
    const cors = corsHeaders(req.headers.get('origin'), config.allowedOrigins);
    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') return reply(405, { error: 'bad_request', message: 'Лише POST' });
    try {
      const caller = await requireOwner(admin, req.headers.get('authorization'));
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        throw new HttpError(400, 'bad_request', 'Тіло запиту — не JSON');
      }
      const request = parseRequest(body);
      switch (request.action) {
        case 'list':
          return reply(200, { users: await listAccounts(admin) });
        case 'create':
          return reply(200, await createAccount(admin, request));
        case 'reset_password':
          return reply(200, await resetPassword(admin, caller, request));
        case 'set_active':
          return reply(200, await setActive(admin, caller, request));
      }
    } catch (e) {
      if (e instanceof HttpError) return reply(e.status, { error: e.code, message: e.message });
      // Деталі — лише в журнал функції; тіло запиту (з паролем) не логується.
      console.error('admin-users:', e instanceof Error ? e.message : e);
      return reply(500, { error: 'server_error', message: 'Внутрішня помилка' });
    }
  };
}
