// Локальна база телефона: черга рухів і копія даних складу в SQLite.
// Пише через мінімальний SqlDriver, тож той самий код працює на expo-sqlite
// у застосунку і на node:sqlite у тестах.
import { MemoryReplica, replicaRowKey, type Change, type OutboxEntry, type OutboxStorage, type SyncTable, type UUID } from '@wms/core';

export type SqlValue = string | number | null;

export interface SqlDriver {
  exec(sql: string): Promise<void>;
  run(sql: string, params?: SqlValue[]): Promise<void>;
  all<T>(sql: string, params?: SqlValue[]): Promise<T[]>;
  first<T>(sql: string, params?: SqlValue[]): Promise<T | null>;
  /** Атомарно: або все, або нічого. Реалізація має серіалізувати записи. */
  transaction<T>(fn: (tx: SqlDriver) => Promise<T>): Promise<T>;
}

export const SCHEMA_VERSION = 1;

export async function migrate(db: SqlDriver): Promise<void> {
  await db.exec(`
    create table if not exists meta (key text primary key, value text not null);
    create table if not exists outbox (
      id         text primary key,
      device_seq integer not null unique,
      kind       text not null,
      state      text not null,
      record     text not null,
      server_seq integer,
      error      text
    );
    create index if not exists outbox_state on outbox (state, device_seq);
    create table if not exists replica (
      tbl  text not null,
      key  text not null,
      row  text not null,
      primary key (tbl, key)
    );
  `);
  await setMeta(db, 'schema_version', String(SCHEMA_VERSION));
}

// ───────────── meta ─────────────

export async function getMeta(db: SqlDriver, key: string): Promise<string | null> {
  return (await db.first<{ value: string }>('select value from meta where key = ?', [key]))?.value ?? null;
}

export async function setMeta(db: SqlDriver, key: string, value: string | null): Promise<void> {
  if (value === null) await db.run('delete from meta where key = ?', [key]);
  else await db.run('insert into meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value', [key, value]);
}

export async function getJson<T>(db: SqlDriver, key: string): Promise<T | null> {
  const v = await getMeta(db, key);
  return v === null ? null : (JSON.parse(v) as T);
}

export async function setJson(db: SqlDriver, key: string, value: unknown): Promise<void> {
  await setMeta(db, key, value === null || value === undefined ? null : JSON.stringify(value));
}

/** Ідентифікатор телефона: створюється один раз і живе, доки встановлено застосунок. */
export async function getOrCreateDeviceId(db: SqlDriver, generate: () => UUID): Promise<UUID> {
  return db.transaction(async (tx) => {
    const existing = await getMeta(tx, 'device_id');
    if (existing) return existing;
    const id = generate();
    await setMeta(tx, 'device_id', id);
    return id;
  });
}

// ───────────── черга ─────────────

interface OutboxRow {
  id: string;
  device_seq: number;
  kind: string;
  state: string;
  record: string;
  server_seq: number | null;
  error: string | null;
}

const fromRow = (r: OutboxRow): OutboxEntry =>
  ({
    kind: r.kind,
    state: r.state,
    record: JSON.parse(r.record),
    ...(r.server_seq !== null ? { server_seq: r.server_seq } : {}),
    ...(r.error !== null ? { error: r.error } : {}),
  }) as OutboxEntry;

export class SqliteOutboxStorage implements OutboxStorage {
  constructor(private readonly db: SqlDriver) {}

  async appendWithSeq(build: (deviceSeq: number) => OutboxEntry): Promise<OutboxEntry> {
    return this.db.transaction(async (tx) => {
      const seq = Number((await getMeta(tx, 'device_seq')) ?? '0') + 1;
      const entry = build(seq);
      await tx.run(
        'insert into outbox (id, device_seq, kind, state, record, server_seq, error) values (?, ?, ?, ?, ?, ?, ?)',
        [entry.record.id, seq, entry.kind, entry.state, JSON.stringify(entry.record), entry.server_seq ?? null, entry.error ?? null],
      );
      await setMeta(tx, 'device_seq', String(seq));
      return entry;
    });
  }

  async list(): Promise<OutboxEntry[]> {
    return (await this.db.all<OutboxRow>('select * from outbox order by device_seq')).map(fromRow);
  }

  async update(entries: OutboxEntry[]): Promise<void> {
    if (entries.length === 0) return;
    await this.db.transaction(async (tx) => {
      for (const e of entries) {
        await tx.run('update outbox set state = ?, server_seq = ?, error = ? where id = ?', [
          e.state,
          e.server_seq ?? null,
          e.error ?? null,
          e.record.id,
        ]);
      }
    });
  }

  async remove(ids: UUID[]): Promise<void> {
    if (ids.length === 0) return;
    await this.db.transaction(async (tx) => {
      for (const id of ids) await tx.run('delete from outbox where id = ?', [id]);
    });
  }

  /** Скільки записів ще не прийняв сервер — для попередження перед виходом. */
  async pendingCount(): Promise<number> {
    return (await this.db.first<{ n: number }>(`select count(*) as n from outbox where state = 'pending'`))?.n ?? 0;
  }

  /** Відхилені записи, які завідувач уже розібрав в адмінці, можна прибрати з телефона. */
  async dismissRejected(id: UUID): Promise<void> {
    await this.db.run(`delete from outbox where id = ? and state = 'rejected'`, [id]);
  }
}

// ───────────── копія складу ─────────────

/**
 * Копія даних складу: SQLite — для збереження, пам'ять — для миттєвих пошуків під час
 * сканування. Зміни й курсор записуються в одній транзакції; пам'ять оновлюється після фіксації.
 */
export class SqliteReplica extends MemoryReplica {
  private constructor(private readonly db: SqlDriver) {
    super();
  }

  static async open(db: SqlDriver): Promise<SqliteReplica> {
    const r = new SqliteReplica(db);
    await r.hydrate();
    return r;
  }

  private async hydrate(): Promise<void> {
    this.clearMemory();
    for (const row of await this.db.all<{ tbl: SyncTable; row: string }>('select tbl, row from replica')) {
      this.put(row.tbl, JSON.parse(row.row));
    }
    this._cursor = Number((await getMeta(this.db, 'replica_cursor')) ?? '0');
    this.lastSyncAt = await getMeta(this.db, 'replica_last_sync_at');
    this._epoch = await getMeta(this.db, 'server_epoch');
  }

  override async setEpoch(epoch: string): Promise<void> {
    await this.db.transaction(async (tx) => setMeta(tx, 'server_epoch', epoch));
    this._epoch = epoch;
  }

  override async applyChanges(changes: Change[], cursor: number, serverTime: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      for (const c of changes) {
        if (c.table === 'deleted') {
          await tx.run('delete from replica where tbl = ? and key = ?', [c.row.table, c.row.id]);
          continue;
        }
        await tx.run(
          'insert into replica (tbl, key, row) values (?, ?, ?) on conflict (tbl, key) do update set row = excluded.row',
          [c.table, replicaRowKey(c.table, c.row), JSON.stringify(c.row)],
        );
      }
      const next = Math.max(this._cursor, cursor);
      await setMeta(tx, 'replica_cursor', String(next));
      await setMeta(tx, 'replica_last_sync_at', serverTime);
    });
    await super.applyChanges(changes, cursor, serverTime);
  }

  /** Інший склад або відновлена база: стерти копію й почати з курсора 0 (епоха лишається). */
  override async reset(): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.run('delete from replica');
      await setMeta(tx, 'replica_cursor', null);
      await setMeta(tx, 'replica_last_sync_at', null);
    });
    this.clearMemory();
  }
}
export { createMutex } from './mutex';
