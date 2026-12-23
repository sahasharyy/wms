// Мінімальний фейк Supabase для наскрізної перевірки мобільного застосунку у вебрежимі.
// Справжня схема й функції (push_batch, pull_changes, RLS) виконуються в PGlite від імені
// користувача з токена — так, як це робить PostgREST. Auth лише видає токен із sub.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { asUser, createDb, rpc, type Db } from '../db/harness.ts';

const ROOT = join(import.meta.dirname, '..', '..');

export interface FakeSupabase {
  db: Db;
  url: string;
  users: Record<string, { id: string; email: string; password: string }>;
  close(): Promise<void>;
}

const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

function jwt(sub: string, email: string): string {
  const now = Math.floor(Date.now() / 1000);
  // Підпис не перевіряється: фейк довіряє власним токенам.
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub, email, role: 'authenticated', aud: 'authenticated', iat: now, exp: now + 3600 })}.fake`;
}

function subOf(req: IncomingMessage): string | null {
  const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
  const payload = token?.split('.')[1];
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString()).sub ?? null;
  } catch {
    return null;
  }
}

async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString();
  return text ? JSON.parse(text) : {};
}

function send(res: ServerResponse, status: number, data?: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(data === undefined ? undefined : JSON.stringify(data));
}

/** Склад K1 із seed.sql з комірником kom1@wms.test і порожній K2 з kom2@wms.test (пароль обох — test-pass). */
export async function startFakeSupabase(port = 54321): Promise<FakeSupabase> {
  const db = await createDb();
  await db.exec(readFileSync(join(ROOT, 'supabase', 'seed.sql'), 'utf8'));
  await db.query(`insert into warehouses (code, name) values ('K2', 'Другий склад')`);
  const users: FakeSupabase['users'] = {};
  for (const [login, name, warehouse] of [['kom1', 'Комірник 1', 'K1'], ['kom2', 'Комірник 2', 'K2']] as const) {
    const id = randomUUID();
    const email = `${login}@wms.test`;
    await db.query('insert into auth.users (id, email, raw_user_meta_data) values ($1, $2, $3)', [id, email, JSON.stringify({ full_name: name })]);
    await db.query(`insert into user_warehouses (user_id, warehouse_id, role) select $1, id, 'storekeeper' from warehouses where code = $2`, [id, warehouse]);
    users[login] = { id, email, password: 'test-pass' };
  }
  const byEmail = new Map(Object.values(users).map((u) => [u.email, u]));

  const session = (u: { id: string; email: string }) => ({
    access_token: jwt(u.id, u.email),
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_token: `refresh-${u.id}`,
    user: { id: u.id, aud: 'authenticated', role: 'authenticated', email: u.email, app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() },
  });

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (req.method === 'OPTIONS') return send(res, 204);
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;

    if (path === '/auth/v1/token') {
      const b = await body(req);
      if (url.searchParams.get('grant_type') === 'refresh_token') {
        const u = Object.values(users).find((x) => `refresh-${x.id}` === b.refresh_token);
        return u ? send(res, 200, session(u)) : send(res, 400, { error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' });
      }
      const u = byEmail.get(String(b.email).toLowerCase());
      if (!u || u.password !== b.password) return send(res, 400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
      return send(res, 200, session(u));
    }
    if (path === '/auth/v1/logout') return send(res, 204);

    const sub = subOf(req);
    if (path === '/auth/v1/user') {
      const u = Object.values(users).find((x) => x.id === sub);
      return u ? send(res, 200, session(u).user) : send(res, 401, { msg: 'invalid JWT' });
    }
    if (!sub) return send(res, 401, { code: 'PGRST301', message: 'JWT required' });

    if (path === '/rest/v1/profiles') {
      const rows = await asUser(db, sub, (tx) => tx.query('select full_name from profiles where user_id = $1', [sub]));
      return send(res, 200, rows.rows);
    }
    if (path === '/rest/v1/user_warehouses') {
      const rows = await asUser(db, sub, (tx) =>
        tx.query<{ role: string; id: string; code: string; name: string }>(
          'select uw.role, w.id, w.code, w.name from user_warehouses uw join warehouses w on w.id = uw.warehouse_id where uw.user_id = $1',
          [sub],
        ),
      );
      return send(res, 200, rows.rows.map((r) => ({ role: r.role, warehouses: { id: r.id, code: r.code, name: r.name } })));
    }
    const fn = /^\/rest\/v1\/rpc\/(push_batch|pull_changes|sync_epoch)$/.exec(path)?.[1];
    if (fn) {
      try {
        return send(res, 200, await rpc(db, sub, fn, await body(req)));
      } catch (e: any) {
        return send(res, 400, { code: e?.code ?? 'P0001', message: e?.message ?? String(e) });
      }
    }
    return send(res, 404, { message: `fake-supabase: ${req.method} ${path} not implemented` });
  };

  // PGlite — одне з'єднання, а asUser перемикає на ньому роль: запити лише по черзі.
  let queue: Promise<unknown> = Promise.resolve();
  const server: Server = createServer((req, res) => {
    queue = queue.then(() => handle(req, res).catch((e) => send(res, 500, { message: String(e) })));
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  return {
    db,
    url: `http://127.0.0.1:${port}`,
    users,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
