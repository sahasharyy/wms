// SqlDriver поверх вбудованого node:sqlite — для тестів локальної бази без телефона.
import { DatabaseSync } from 'node:sqlite';
import type { SqlDriver, SqlValue } from '@wms/local-db';
import { createMutex } from '../src/mutex';

export function openNodeDriver(path: string): SqlDriver & { close(): void } {
  const db = new DatabaseSync(path);
  db.exec('pragma journal_mode = wal');
  const exclusive = createMutex();

  const raw: SqlDriver = {
    async exec(sql) {
      db.exec(sql);
    },
    async run(sql, params: SqlValue[] = []) {
      db.prepare(sql).run(...params);
    },
    async all<T>(sql: string, params: SqlValue[] = []) {
      return db.prepare(sql).all(...params) as T[];
    },
    async first<T>(sql: string, params: SqlValue[] = []) {
      return (db.prepare(sql).get(...params) as T | undefined) ?? null;
    },
    transaction: () => {
      throw new Error('nested transactions are not supported');
    },
  };

  return {
    ...raw,
    run: (sql, params) => exclusive(() => raw.run(sql, params)),
    exec: (sql) => exclusive(() => raw.exec(sql)),
    transaction: (fn) =>
      exclusive(async () => {
        db.exec('begin immediate');
        try {
          const result = await fn(raw);
          db.exec('commit');
          return result;
        } catch (e) {
          db.exec('rollback');
          throw e;
        }
      }),
    close: () => db.close(),
  };
}
