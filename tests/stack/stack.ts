// Локальний «Supabase» для наскрізних тестів адмінки: справжній Postgres, справжній PostgREST
// (той самий REST, що й у Supabase, з RLS) і невеликий Node-шлюз із заглушкою Auth, яка підписує JWT.
// Міграції — ті самі, що на живому проєкті; заглушка auth — та сама, що в тестах PGlite.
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
  const people: Array<[string, string, string | null, string | null]> = [
    ['owner', 'Власник', 'owner', null],
    ['sales', 'Менеджер продажу', 'sales_manager', null],
    ['zav', 'Завідувач K1', null, 'warehouse_manager'],
    ['kom1', 'Комірник 1', null, 'storekeeper'],
  ];
  for (const [key, name, global, whRole] of people) {
    const id = randomUUID();
    users[key] = { id, email: `${key}@wms.test` };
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
  const session = (u: StackUser) => ({
    access_token: token(u),
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_token: `refresh-${u.id}`,
    user: { id: u.id, email: u.email, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: new Date(0).toISOString() },
  });

  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
    'Access-Control-Expose-Headers': 'Content-Range, Content-Profile, Preference-Applied',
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
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      return res.end();
    }
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    const claims = bearer ? verifyJwt(bearer) : null;

    if (url.pathname.startsWith('/auth/v1/')) {
      const body = await readBody(req);
      const route = url.pathname.slice('/auth/v1'.length);
      if (route === '/token') {
        const p = body.length ? JSON.parse(body.toString()) : {};
        const grant = url.searchParams.get('grant_type');
        const user =
          grant === 'refresh_token'
            ? Object.values(users).find((u) => p.refresh_token === `refresh-${u.id}`)
            : Object.values(users).find((u) => u.email === String(p.email ?? '').toLowerCase() && p.password === STACK_PASSWORD);
        return user ? json(res, 200, session(user)) : json(res, 400, { error: 'invalid_grant', error_description: 'Invalid login credentials', msg: 'Invalid login credentials', code: 'invalid_credentials' });
      }
      if (route === '/user') {
        const user = claims && Object.values(users).find((u) => u.id === claims.sub);
        return user ? json(res, 200, session(user).user) : json(res, 401, { msg: 'invalid JWT' });
      }
      if (route === '/logout') {
        res.writeHead(204, cors);
        return res.end();
      }
      return json(res, 404, { msg: `auth route ${route} is not in the local stack` });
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

  return {
    url: `http://127.0.0.1:${port}`,
    users,
    sql: psql,
    token,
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
