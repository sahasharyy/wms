import { Platform } from 'react-native';
import * as SQLite from 'expo-sqlite';
import { createMutex, type SqlDriver, type SqlValue } from '@wms/local-db';

type Conn = Pick<SQLite.SQLiteDatabase, 'execAsync' | 'runAsync' | 'getAllAsync' | 'getFirstAsync'>;

function wrap(conn: Conn): Omit<SqlDriver, 'transaction'> {
  return {
    exec: (sql) => conn.execAsync(sql),
    run: async (sql, params: SqlValue[] = []) => {
      await conn.runAsync(sql, params);
    },
    all: <T,>(sql: string, params: SqlValue[] = []) => conn.getAllAsync<T>(sql, params),
    first: <T,>(sql: string, params: SqlValue[] = []) => conn.getFirstAsync<T>(sql, params),
  };
}

/**
 * SqlDriver поверх expo-sqlite. Усі записи йдуть через одну чергу: ексклюзивна транзакція
 * працює на окремому з'єднанні, і паралельний запис з основного дав би «database is locked».
 */
export async function openExpoDriver(name = 'wms.db'): Promise<SqlDriver> {
  const db = await SQLite.openDatabaseAsync(name);
  await db.execAsync('pragma journal_mode = wal');
  const exclusive = createMutex();
  const base = wrap(db);

  const noNested = (): never => {
    throw new Error('nested transactions are not supported');
  };

  return {
    ...base,
    exec: (sql) => exclusive(() => base.exec(sql)),
    run: (sql, params) => exclusive(() => base.run(sql, params)),
    transaction: <T,>(fn: (tx: SqlDriver) => Promise<T>) =>
      exclusive(async () => {
        let result!: T;
        if (Platform.OS === 'web') {
          // У вебі (лише для наскрізних тестів) ексклюзивних транзакцій немає; записи й так
          // ідуть по одному через exclusive, тож звичайна транзакція на тому самому з'єднанні безпечна.
          await db.withTransactionAsync(async () => {
            result = await fn({ ...base, transaction: noNested });
          });
          return result;
        }
        await db.withExclusiveTransactionAsync(async (txn) => {
          result = await fn({ ...wrap(txn), transaction: noNested });
        });
        return result;
      }),
  };
}
