// Локальний «Supabase» для наскрізних тестів адмінки: справжній Postgres, справжній PostgREST
// (той самий REST, що й у Supabase, з RLS) і невеликий Node-шлюз із заглушкою Auth, яка підписує JWT.
// Міграції — ті самі, що на живому проєкті; заглушка auth — та сама, що в тестах PGlite.
// Шлюз також відповідає на потрібну частину Admin API Auth (створення, список, пароль, бан)
// і віддає Edge Function admin-users з тим самим handler.ts, що розгортається в Supabase.
//
// Потрібні: PostgreSQL (initdb/postgres у /usr/lib/postgresql/*/bin, psql) і бінарник PostgREST
// (змінна POSTGREST_BIN або postgrest у PATH). Запуск від root — через користувача postgres.

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AUTH_STUB } from '../db/harness.ts';
import { createHandler } from '../../supabase/functions/admin-users/handler.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const JWT_SECRET = 'local-stack-jwt-secret-at-least-32-characters';
export const STACK_PASSWORD = 'test-pass';

export interface StackUser {
  id: string;
  email: string;
}

export interface Stack {
  url: string;
  users: Record<string, StackUser>;
  /** SQL від імені суперкористувача (підготовка даних і перевірки). */
  sql(query: string): string;
  /** JWT користувача — щоб викликати REST/RPC з тесту від його імені. */
  token(user: StackUser): string;
  /** Ключ service_role стенду (для тестів серверних функцій). */
  serviceKey: string;
  /** Пароль облікового запису в заглушці Auth (після створення чи скидання через Admin API). */
  passwordOf(email: string): string | undefined;
  stop(): Promise<void>;
}

function pgBin(name: string): string {
  const base = '/usr/lib/postgresql';
  const versions = existsSync(base) ? readdirSync(base).sort((a, b) => Number(b) - Number(a)) : [];
  for (const v of versions) {
    const p = join(base, v, 'bin', name);
    if (existsSync(p)) return p;
  }
  return name;
}

const b64url = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

export function signJwt(claims: Record<string, unknown>): string {
  const head = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(claims)}`;
  return `${head}.${createHmac('sha256', JWT_SECRET).update(head).digest('base64url')}`;
}

function verifyJwt(token: string): Record<string, any> | null {
  const [h, p, s] = token.split('.');
  if (!h || !p || !s) return null;
  if (createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest('base64url') !== s) return null;
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
  return claims.exp && claims.exp * 1000 < Date.now() ? null : claims;
}

async function waitFor(check: () => Promise<boolean>, what: string, ms = 20_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Не дочекались: ${what}`);
}

export async function startStack(opts: { port?: number; pgPort?: number; restPort?: number; log?: boolean } = {}): Promise<Stack> {
  const port = opts.port ?? 54321;
  const pgPort = opts.pgPort ?? 54329;
  const restPort = opts.restPort ?? 54330;
  const asRoot = process.getuid?.() === 0;
  // Від root Postgres не стартує: команди йдуть через runuser, каталог даних — користувача postgres.
  const run = (cmd: string, args: string[], input?: string) =>
    execFileSync(asRoot ? 'runuser' : cmd, asRoot ? ['-u', 'postgres', '--', cmd, ...args] : args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });

  const dir = mkdtempSync(join(tmpdir(), 'wms-stack-'));
  chmodSync(dir, 0o777);
  const data = join(dir, 'data');
  run(pgBin('initdb'), ['-D', data, '-U', 'postgres', '--auth=trust', '-E', 'UTF8', '--no-locale']);
  const pg = spawn(asRoot ? 'runuser' : pgBin('postgres'), [
    ...(asRoot ? ['-u', 'postgres', '--', pgBin('postgres')] : []),
    '-D', data, '-p', String(pgPort), '-k', dir, '-c', 'listen_addresses=127.0.0.1', '-c', 'fsync=off', '-c', 'synchronous_commit=off',
  ], { stdio: opts.log ? 'inherit' : 'ignore' });

  const psql = (sql: string) => {
    const file = join(dir, `q-${randomUUID()}.sql`);
    writeFileSync(file, sql);
    chmodSync(file, 0o644);
    try {
      return run('psql', ['-h', dir, '-p', String(pgPort), '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt', '-f', file]);
    } finally {
      rmSync(file, { force: true });
    }
  };
  await waitFor(async () => {
    psql('select 1');
    return true;
  }, 'Postgres');

  psql(AUTH_STUB);
  const migrations = join(ROOT, 'supabase', 'migrations');
  for (const f of readdirSync(migrations).filter((f) => f.endsWith('.sql')).sort()) psql(readFileSync(join(migrations, f), 'utf8'));
  psql(readFileSync(join(ROOT, 'supabase', 'seed.sql'), 'utf8'));
  psql(`create role authenticator login password 'authenticator' noinherit;
        grant anon, authenticated, service_role to authenticator;`);

  // Користувачі тестового складу K1: так само, як scripts/create-test-users.ts на живому проєкті.
  const users: Record<string, StackUser> = {};
  // Стан заглушки Auth: усі облікові записи, зокрема створені через Admin API під час тесту.
  interface Account {
    id: string;
    email: string;
    password: string;
    created_at: string;
    last_sign_in_at: string | null;
    banned_until: string | null;
    user_metadata: Record<string, unknown>;
  }
  const accounts = new Map<string, Account>();
  const people: Array<[string, string, string | null, string | null]> = [
    ['owner', 'Власник', 'owner', null],
    ['sales', 'Менеджер продажу', 'sales_manager', null],
    ['zav', 'Завідувач K1', null, 'warehouse_manager'],
    ['kom1', 'Комірник 1', null, 'storekeeper'],
  ];
  for (const [key, name, global, whRole] of people) {
    const id = randomUUID();
    users[key] = { id, email: `${key}@wms.test` };
    accounts.set(id, { id, email: `${key}@wms.test`, password: STACK_PASSWORD, created_at: new Date().toISOString(), last_sign_in_at: null, banned_until: null, user_metadata: { full_name: name } });
    psql(`insert into auth.users (id, email, raw_user_meta_data) values ('${id}', '${key}@wms.test', '{"full_name": "${name}"}');
          ${global ? `update public.profiles set global_role = '${global}' where user_id = '${id}';` : ''}
          ${whRole ? `insert into public.user_warehouses (user_id, warehouse_id, role) select '${id}', id, '${whRole}' from public.warehouses where code = 'K1';` : ''}`);
  }

  const bin = process.env.POSTGREST_BIN ?? 'postgrest';
  const rest: ChildProcess = spawn(bin, [], {
    env: {
      ...process.env,
      PGRST_DB_URI: `postgres://authenticator:authenticator@127.0.0.1:${pgPort}/postgres`,
      PGRST_DB_SCHEMAS: 'public',
      PGRST_DB_ANON_ROLE: 'anon',
      PGRST_JWT_SECRET: JWT_SECRET,
      PGRST_SERVER_HOST: '127.0.0.1',
      PGRST_SERVER_PORT: String(restPort),
      PGRST_DB_POOL: '4',
      PGRST_LOG_LEVEL: opts.log ? 'info' : 'crit',
    },
    stdio: opts.log ? 'inherit' : 'ignore',
  });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${restPort}/`)).ok, 'PostgREST');

  const token = (u: StackUser) =>
    signJwt({ sub: u.id, email: u.email, role: 'authenticated', aud: 'authenticated', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 });
  const serviceKey = signJwt({ role: 'service_role', iss: 'local-stack', iat: Math.floor(Date.now() / 1000) });
  const authUser = (a: Account) => ({
    id: a.id,
    email: a.email,
    aud: 'authenticated',
    role: 'authenticated',
    app_metadata: { provider: 'email' },
    user_metadata: a.user_metadata,
    email_confirmed_at: a.created_at,
    created_at: a.created_at,
    updated_at: a.created_at,
    last_sign_in_at: a.last_sign_in_at,
    banned_until: a.banned_until,
  });
  const session = (a: Account) => ({
    access_token: token(a),
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_token: `refresh-${a.id}`,
    user: authUser(a),
  });
  const banned = (a: Account) => !!a.banned_until && Date.parse(a.banned_until) > Date.now();
  const sqlText = (v: string) => `'${v.replaceAll("'", "''")}'`;
  const functions: Record<string, (req: Request) => Promise<Response>> = {};

  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
    'Access-Control-Expose-Headers': 'Content-Range, Content-Profile, Preference-Applied, X-Supabase-Api-Version',
  };
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { ...cors, 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const readBody = (req: IncomingMessage) =>
    new Promise<Buffer>((resolve) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks)));
    });

  const gateway: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    // Preflight до функцій відповідає сама функція, як за шлюзом Supabase.
    if (req.method === 'OPTIONS' && !url.pathname.startsWith('/functions/v1/')) {
      res.writeHead(204, cors);
      return res.end();
    }
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    const claims = bearer ? verifyJwt(bearer) : null;

    if (url.pathname.startsWith('/auth/v1/')) {
      const body = await readBody(req);
      const route = url.pathname.slice('/auth/v1'.length);
      // Як GoTrue: за цим заголовком auth-js читає машинний код помилки (email_exists тощо).
      res.setHeader('x-supabase-api-version', '2024-01-01');
      if (route === '/token') {
        const p = body.length ? JSON.parse(body.toString()) : {};
        const grant = url.searchParams.get('grant_type');
        const all = [...accounts.values()];
        const account =
          grant === 'refresh_token'
            ? all.find((a) => p.refresh_token === `refresh-${a.id}`)
            : all.find((a) => a.email === String(p.email ?? '').toLowerCase() && p.password === a.password);
        if (!account) return json(res, 400, { error: 'invalid_grant', error_description: 'Invalid login credentials', msg: 'Invalid login credentials', code: 'invalid_credentials' });
        if (banned(account)) return json(res, 400, { error: 'invalid_grant', msg: 'User is banned', code: 'user_banned' });
        account.last_sign_in_at = new Date().toISOString();
        return json(res, 200, session(account));
      }
      if (route === '/user') {
        const account = claims?.sub ? accounts.get(claims.sub) : undefined;
        if (!account) return json(res, 401, { msg: 'invalid JWT', code: 'bad_jwt' });
        // Зміна власного пароля (supabase.auth.updateUser): як у Supabase — новий має відрізнятися від старого.
        if (req.method === 'PUT') {
          const p = body.length ? JSON.parse(body.toString()) : {};
          if (p.password !== undefined) {
            if (String(p.password).length < 6) return json(res, 422, { code: 'weak_password', msg: 'Password should be at least 6 characters.', weak_password: { reasons: ['length'] } });
            if (String(p.password) === account.password) return json(res, 422, { code: 'same_password', msg: 'New password should be different from the old password.' });
            account.password = String(p.password);
          }
        }
        return json(res, 200, authUser(account));
      }
      if (route.startsWith('/admin/users')) {
        if (claims?.role !== 'service_role') return json(res, 403, { msg: 'User not allowed', code: 'not_admin' });
        const p = body.length ? JSON.parse(body.toString()) : {};
        const id = route.slice('/admin/users/'.length);
        if (route === '/admin/users' && req.method === 'GET') {
          const page = Number(url.searchParams.get('page') ?? 1);
          const perPage = Number(url.searchParams.get('per_page') ?? 50);
          const list = [...accounts.values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
          res.setHeader('x-total-count', String(list.length));
          return json(res, 200, { users: list.slice((page - 1) * perPage, page * perPage).map(authUser), aud: 'authenticated' });
        }
        if (route === '/admin/users' && req.method === 'POST') {
          const email = String(p.email ?? '').toLowerCase();
          if ([...accounts.values()].some((a) => a.email === email)) {
            return json(res, 422, { code: 'email_exists', msg: 'A user with this email address has already been registered' });
          }
          if (String(p.password ?? '').length < 6) return json(res, 422, { code: 'weak_password', msg: 'Password should be at least 6 characters.', weak_password: { reasons: ['length'] } });
          const account: Account = {
            id: randomUUID(),
            email,
            password: String(p.password),
            created_at: new Date().toISOString(),
            last_sign_in_at: null,
            banned_until: null,
            user_metadata: p.user_metadata ?? {},
          };
          psql(`insert into auth.users (id, email, raw_user_meta_data) values ('${account.id}', ${sqlText(email)}, ${sqlText(JSON.stringify(account.user_metadata))}::jsonb);`);
          accounts.set(account.id, account);
          return json(res, 200, authUser(account));
        }
        const account = accounts.get(id);
        if (!account) return json(res, 404, { code: 'user_not_found', msg: 'User not found' });
        if (req.method === 'GET') return json(res, 200, authUser(account));
        if (req.method === 'PUT') {
          if (p.password !== undefined) {
            if (String(p.password).length < 6) return json(res, 422, { code: 'weak_password', msg: 'Password should be at least 6 characters.', weak_password: { reasons: ['length'] } });
            account.password = String(p.password);
          }
          if (p.ban_duration === 'none') account.banned_until = null;
          else if (typeof p.ban_duration === 'string') {
            const hours = Number(p.ban_duration.replace(/h$/, ''));
            account.banned_until = new Date(Date.now() + hours * 3_600_000).toISOString();
          }
          return json(res, 200, authUser(account));
        }
        if (req.method === 'DELETE') {
          psql(`delete from auth.users where id = '${account.id}';`);
          accounts.delete(account.id);
          return json(res, 200, {});
        }
      }
      if (route === '/logout') {
        res.writeHead(204, cors);
        return res.end();
      }
      return json(res, 404, { msg: `auth route ${route} is not in the local stack` });
    }

    if (url.pathname.startsWith('/functions/v1/')) {
      const fn = functions[url.pathname.slice('/functions/v1/'.length)];
      if (!fn) return json(res, 404, { message: 'function not found' });
      const body = await readBody(req);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
      const out = await fn(new Request(`http://127.0.0.1${url.pathname}`, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method ?? '') ? undefined : new Uint8Array(body) }));
      const h: Record<string, string> = {};
      out.headers.forEach((v, k) => (h[k] = v));
      res.writeHead(out.status, h);
      return res.end(Buffer.from(await out.arrayBuffer()));
    }

    if (url.pathname.startsWith('/rest/v1')) {
      const headers: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !['host', 'authorization', 'apikey', 'origin', 'referer'].includes(k)) headers[k] = v;
      // Як шлюз Supabase: справжній JWT користувача — далі, ключ проєкту без сесії — анонімний запит.
      if (claims) headers.authorization = `Bearer ${bearer}`;
      const body = await readBody(req);
      const up = httpRequest(
        { host: '127.0.0.1', port: restPort, method: req.method, path: url.pathname.slice('/rest/v1'.length) + url.search || '/', headers },
        (upRes) => {
          const h: Record<string, string | string[]> = { ...cors };
          for (const [k, v] of Object.entries(upRes.headers)) if (v !== undefined && !k.startsWith('access-control')) h[k] = v;
          res.writeHead(upRes.statusCode ?? 502, h);
          upRes.pipe(res);
        },
      );
      up.on('error', (e) => json(res, 502, { message: e.message }));
      up.end(body);
      return;
    }
    json(res, 404, { message: 'not found' });
  });
  await new Promise<void>((r) => gateway.listen(port, '127.0.0.1', r));
  functions['admin-users'] = createHandler({ url: `http://127.0.0.1:${port}`, serviceKey });

  return {
    url: `http://127.0.0.1:${port}`,
    users,
    sql: psql,
    token,
    serviceKey,
    passwordOf: (email) => [...accounts.values()].find((a) => a.email === email.toLowerCase())?.password,
    async stop() {
      gateway.close();
      rest.kill('SIGTERM');
      const exited = new Promise((r) => pg.once('exit', r));
      // Сигнал отримав би runuser, а не postgres: зупиняємо сервер штатно.
      run(pgBin('pg_ctl'), ['stop', '-D', data, '-m', 'fast', '-w']);
      await exited;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
