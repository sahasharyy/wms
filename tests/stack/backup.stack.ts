// Резервна копія і відновлення (scripts/backup-db.sh, scripts/restore-db.sh) на справжньому Postgres стенду:
// копія шифрується, відновлюється в нову базу, лічильники збігаються, чужий пароль не підходить.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStack, type Stack } from './stack.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const PG_PORT = 54359;
const source = `postgres://postgres@127.0.0.1:${PG_PORT}/postgres`;
const target = `postgres://postgres@127.0.0.1:${PG_PORT}/restored`;
let stack: Stack;
let out: string;

beforeAll(async () => {
  stack = await startStack({ port: 54351, pgPort: PG_PORT, restPort: 54360 });
  out = mkdtempSync(join(tmpdir(), 'wms-backup-'));
}, 60_000);
afterAll(() => {
  stack?.stop();
  if (out) rmSync(out, { recursive: true, force: true });
});

const sh = (script: string, args: string[], env: Record<string, string>) =>
  spawnSync(join(ROOT, 'scripts', script), args, { env: { ...process.env, ...env }, encoding: 'utf8' });

describe('резервна копія', () => {
  it('шифрує, відновлює в нову базу з тими самими лічильниками й відмовляє з чужим паролем', () => {
    stack.sql(`
      insert into documents (type, warehouse_id, status, note) select 'receipt', id, 'open', 'бекап' from warehouses where code = 'K1';
      create schema if not exists supabase_migrations;
      create table if not exists supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
      insert into supabase_migrations.schema_migrations (version, name) values ('20261211000001', 'init'), ('20261212000011', 'inventory');`);
    const made = sh('backup-db.sh', [out], { DATABASE_URL: source, BACKUP_PASSPHRASE: 'test-pass' });
    expect(made.status, made.stderr).toBe(0);
    const file = readdirSync(out).find((f) => f.endsWith('.tar.gpg'));
    expect(file).toBeTruthy();
    expect(made.stdout).toContain('documents=1');

    // Нова база як у свіжому проєкті Supabase: схема auth є, public порожня.
    stack.sql('create database restored');
    // Тригер профілю зі схеми auth тут відпадає (функції в public ще немає) — його відтворює restore-db.sh.
    execFileSync('bash', ['-c', `pg_dump "${source}" --schema-only --schema=auth | psql -q "${target}" 2>/dev/null`]);
    execFileSync('psql', [target, '-q', '-c', 'drop schema public cascade; create schema public;']);

    const wrong = sh('restore-db.sh', [join(out, file!)], { DATABASE_URL: target, BACKUP_PASSPHRASE: 'nope' });
    expect(wrong.status).not.toBe(0);

    const restored = sh('restore-db.sh', [join(out, file!)], { DATABASE_URL: target, BACKUP_PASSPHRASE: 'test-pass' });
    expect(restored.status, restored.stderr + restored.stdout).toBe(0);
    expect(restored.stdout).toContain('лічильники збігаються');
    const q = (sql: string) => execFileSync('psql', [target, '-qAt', '-c', sql], { encoding: 'utf8' }).trim();
    expect(q(`select note from documents`)).toBe('бекап');
    expect(q('select epoch::text from sync_meta')).not.toBe(stack.sql('select epoch::text from sync_meta').trim());
    expect(Number(q('select count(*) from auth.users'))).toBeGreaterThan(0);
    expect(q(`select count(*) from pg_trigger where tgname = 'create_profile' and tgrelid = 'auth.users'::regclass`)).toBe('1');
    expect(q('select string_agg(version, \',\' order by version) from supabase_migrations.schema_migrations')).toBe('20261211000001,20261212000011');
  }, 60_000);
});
