import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';
import * as Crypto from 'expo-crypto';
import * as Network from 'expo-network';
import {
  Outbox,
  SyncClient,
  localBalances,
  passwordErrorText,
  uuidv7,
  type BalanceKey,
  type BinCountDraft,
  type MovementDraft,
  type OutboxEntry,
  type UUID,
} from '@wms/core';
import { SqliteOutboxStorage, SqliteReplica, getJson, getMeta, getOrCreateDeviceId, migrate, setJson, setMeta, type SqlDriver } from '@wms/local-db';
import { openExpoDriver } from '../lib/expo-driver';
import { supabase } from '../lib/supabase';
import { AuthRequiredError, supabaseTransport } from '../lib/transport';

export interface LocalUser {
  id: UUID;
  email: string;
  name: string;
  /** Пароль видав власник: до зміни застосунок показує лише екран зміни пароля. */
  mustChangePassword?: boolean;
}

export interface LocalWarehouse {
  id: UUID;
  code: string;
  name: string;
  role: 'storekeeper' | 'warehouse_manager';
}

export interface SyncStatus {
  online: boolean;
  syncing: boolean;
  pending: number;
  rejected: number;
  lastSyncAt: string | null;
  lastError: string | null;
  clockWarning: boolean;
  needsLogin: boolean;
}

interface Ctx {
  ready: boolean;
  user: LocalUser | null;
  warehouse: LocalWarehouse | null;
  status: SyncStatus;
  replica: SqliteReplica | null;
  entries: OutboxEntry[];
  /** Ідентифікатор телефона і скільки операцій на ньому створено всього (останній device_seq) — для звірки гейту 1. */
  device: { id: UUID; seq: number } | null;
  /** Знімок із сервера + черга. */
  balances: Map<BalanceKey, number>;
  /** Зростає після кожного застосування змін із сервера: залежність для обчислень над реплікою. */
  replicaVersion: number;
  /** Повертає користувача, щоб екран входу знав, куди перейти далі. */
  login(email: string, password: string): Promise<LocalUser>;
  /** Перевіряє поточний пароль повторним входом і задає новий; потребує мережі. */
  changePassword(current: string, next: string): Promise<void>;
  logout(force?: boolean): Promise<void>;
  listWarehouses(): Promise<LocalWarehouse[]>;
  chooseWarehouse(w: LocalWarehouse): Promise<void>;
  syncNow(): Promise<void>;
  record(drafts: MovementDraft[]): Promise<void>;
  recordCount(draft: BinCountDraft): Promise<void>;
  dismissRejected(id: UUID): Promise<void>;
}

const AppCtx = createContext<Ctx | null>(null);

export function useApp(): Ctx {
  const ctx = useContext(AppCtx);
  if (!ctx) throw new Error('useApp outside AppProvider');
  return ctx;
}

const random = (n: number) => Crypto.getRandomBytes(n);
const SYNC_INTERVAL_MS = 30_000;
/** Чия копія складу лежить на телефоні: переживає вихід, на відміну від `user`. */
const REPLICA_OWNER = 'replica_owner';

interface Core {
  db: SqlDriver;
  deviceId: UUID;
  storage: SqliteOutboxStorage;
  outbox: Outbox;
  replica: SqliteReplica;
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [core, setCore] = useState<Core | null>(null);
  const [user, setUser] = useState<LocalUser | null>(null);
  const [warehouse, setWarehouse] = useState<LocalWarehouse | null>(null);
  const [entries, setEntries] = useState<OutboxEntry[]>([]);
  const [deviceSeq, setDeviceSeq] = useState(0);
  const [replicaVersion, setReplicaVersion] = useState(0);
  const [status, setStatus] = useState<SyncStatus>({
    online: false,
    syncing: false,
    pending: 0,
    rejected: 0,
    lastSyncAt: null,
    lastError: null,
    clockWarning: false,
    needsLogin: false,
  });
  const userRef = useRef<LocalUser | null>(null);
  userRef.current = user;
  const onlineRef = useRef(false);
  const syncTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── Відкрити локальну базу ──
  useEffect(() => {
    (async () => {
      const db = await openExpoDriver();
      await migrate(db);
      const deviceId = await getOrCreateDeviceId(db, () => uuidv7(Date.now(), random));
      const storage = new SqliteOutboxStorage(db);
      const outbox = new Outbox(storage, { userId: () => userRef.current?.id ?? '', random });
      const replica = await SqliteReplica.open(db);
      const u = await getJson<LocalUser>(db, 'user');
      userRef.current = u;
      setUser(u);
      setWarehouse(await getJson<LocalWarehouse>(db, 'warehouse'));
      setCore({ db, deviceId, storage, outbox, replica });
    })().catch((e) => setStatus((s) => ({ ...s, lastError: String(e) })));
  }, []);

  const refreshQueue = useCallback(async () => {
    if (!core) return;
    const list = await core.outbox.entries();
    setEntries(list);
    setDeviceSeq(Number((await getMeta(core.db, 'device_seq')) ?? '0'));
    setStatus((s) => ({
      ...s,
      pending: list.filter((e) => e.state === 'pending').length,
      rejected: list.filter((e) => e.state === 'rejected').length,
      lastSyncAt: core.replica.lastSyncAt,
    }));
  }, [core]);

  useEffect(() => {
    void refreshQueue();
  }, [refreshQueue]);

  const client = useMemo(() => {
    if (!core || !warehouse) return null;
    return new SyncClient({
      outbox: core.outbox,
      replica: core.replica,
      transport: supabaseTransport,
      deviceId: core.deviceId,
      deviceName: 'mobile',
      warehouseId: warehouse.id,
      clock: () => new Date(),
      onPushed: refreshQueue,
    });
  }, [core, warehouse, refreshQueue]);

  const syncNow = useCallback(async () => {
    if (!client || !userRef.current) return;
    setStatus((s) => ({ ...s, syncing: true }));
    try {
      const report = await client.sync();
      setStatus((s) => ({ ...s, lastError: null, clockWarning: report.clockWarning, needsLogin: false }));
      if (report.pulled > 0 || report.epochReset) setReplicaVersion((v) => v + 1);
    } catch (e) {
      if (e instanceof AuthRequiredError) setStatus((s) => ({ ...s, needsLogin: true }));
      else setStatus((s) => ({ ...s, lastError: e instanceof Error ? e.message : String(e) }));
    } finally {
      setStatus((s) => ({ ...s, syncing: false }));
      await refreshQueue();
    }
  }, [client, refreshQueue]);

  const scheduleSync = useCallback(
    (delayMs = 1500) => {
      if (syncTimer.current) clearTimeout(syncTimer.current);
      syncTimer.current = setTimeout(() => {
        if (onlineRef.current) void syncNow();
      }, delayMs);
    },
    [syncNow],
  );

  // ── Мережа, повернення в застосунок, періодична синхронізація ──
  useEffect(() => {
    const apply = (st: Network.NetworkState) => {
      const online = !!st.isConnected && st.isInternetReachable !== false;
      const cameOnline = online && !onlineRef.current;
      onlineRef.current = online;
      setStatus((s) => ({ ...s, online }));
      if (cameOnline) scheduleSync(300);
    };
    Network.getNetworkStateAsync().then(apply).catch(() => undefined);
    const net = Network.addNetworkStateListener(apply);
    const app = AppState.addEventListener('change', (st) => {
      if (st === 'active') scheduleSync(300);
    });
    const timer = setInterval(() => {
      if (onlineRef.current) void syncNow();
    }, SYNC_INTERVAL_MS);
    return () => {
      net.remove();
      app.remove();
      clearInterval(timer);
    };
  }, [scheduleSync, syncNow]);

  // ── Дії ──
  const login = useCallback(
    async (email: string, password: string) => {
      if (!core) throw new Error('Локальна база ще не відкрита');
      const { data, error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
      if (error || !data.user) {
        if (error && /fetch|network/i.test(error.message)) throw new Error('Немає мережі. Вхід потребує зв’язку з сервером.');
        if (error?.code === 'user_banned') throw new Error('Обліковий запис вимкнено. Зверніться до керівника.');
        throw new Error('Неправильний email або пароль');
      }
      const prev = userRef.current;
      // Автор — із самої черги: після виходу з невідправленим поточного користувача вже немає.
      const foreign = (await core.outbox.pending()).filter((e) => e.record.user_id !== data.user.id).length;
      if (foreign > 0) {
        await supabase.auth.signOut({ scope: 'local' });
        throw new Error(
          `На телефоні ${foreign} невідправлених операцій ${prev ? `користувача ${prev.name || prev.email}` : 'іншого користувача'}. ` +
            'Спершу увійдіть під ним і дочекайтеся синхронізації.',
        );
      }
      const { data: profile } = await supabase.from('profiles').select('full_name, must_change_password')
        .eq('user_id', data.user.id)
        .maybeSingle();
      const next: LocalUser = {
        id: data.user.id,
        email: data.user.email ?? email,
        name: profile?.full_name ?? '',
        mustChangePassword: !!profile?.must_change_password,
      };
      // Склад і його копію вибирав попередній користувач: новий може не мати до нього доступу.
      if ((prev?.id ?? (await getMeta(core.db, REPLICA_OWNER))) !== next.id) {
        await core.replica.reset();
        setReplicaVersion((v) => v + 1);
        await setJson(core.db, 'warehouse', null);
        setWarehouse(null);
      }
      await setMeta(core.db, REPLICA_OWNER, next.id);
      await setJson(core.db, 'user', next);
      userRef.current = next;
      setUser(next);
      setStatus((s) => ({ ...s, needsLogin: false }));
      // Реєструє телефон за користувачем (порожній пакет).
      await supabaseTransport
        .push({ device_id: core.deviceId, device_name: 'mobile', device_clock: new Date().toISOString(), movements: [], bin_counts: [] })
        .catch(() => undefined);
      return next;
    },
    [core],
  );

  const changePassword = useCallback(
    async (current: string, next: string) => {
      const me = userRef.current;
      if (!core || !me) throw new Error('Спершу увійдіть');
      const check = await supabase.auth.signInWithPassword({ email: me.email, password: current });
      if (check.error) throw new Error(passwordErrorText(check.error));
      const upd = await supabase.auth.updateUser({ password: next });
      if (upd.error) throw new Error(passwordErrorText(upd.error));
      const flag = await supabase.rpc('password_changed');
      if (flag.error) throw new Error(passwordErrorText(flag.error));
      const updated: LocalUser = { ...me, mustChangePassword: false };
      await setJson(core.db, 'user', updated);
      userRef.current = updated;
      setUser(updated);
    },
    [core],
  );

  const logout = useCallback(
    async (force = false) => {
      if (!core) return;
      const pending = await core.storage.pendingCount();
      if (pending > 0 && !force) throw new Error(`pending:${pending}`);
      await supabase.auth.signOut({ scope: 'local' }).catch(() => undefined);
      await setJson(core.db, 'user', null);
      userRef.current = null;
      setUser(null);
    },
    [core],
  );

  const listWarehouses = useCallback(async (): Promise<LocalWarehouse[]> => {
    if (!userRef.current) return [];
    const { data, error } = await supabase
      .from('user_warehouses')
      .select('role, warehouses(id, code, name)')
      .eq('user_id', userRef.current.id);
    if (error) throw new Error('Не вдалося отримати список складів. Перевірте мережу.');
    return (data ?? []).map((r: any) => ({ id: r.warehouses.id, code: r.warehouses.code, name: r.warehouses.name, role: r.role }));
  }, []);

  const chooseWarehouse = useCallback(
    async (w: LocalWarehouse) => {
      if (!core) return;
      if (warehouse && warehouse.id !== w.id) {
        const pending = await core.storage.pendingCount();
        if (pending > 0) throw new Error(`Спершу відправте ${pending} операцій складу ${warehouse.code}.`);
        await core.replica.reset();
        setReplicaVersion((v) => v + 1);
      }
      await setJson(core.db, 'warehouse', w);
      setWarehouse(w);
    },
    [core, warehouse],
  );

  // Після вибору складу — одразу забрати дані.
  useEffect(() => {
    if (client) scheduleSync(0);
  }, [client, scheduleSync]);

  const record = useCallback(
    async (drafts: MovementDraft[]) => {
      if (!core) throw new Error('Локальна база ще не відкрита');
      try {
        for (const d of drafts) await core.outbox.recordMovement(d);
      } finally {
        // Навіть якщо записалася лише частина: інакше повтор провів би записане вдруге.
        await refreshQueue();
        scheduleSync();
      }
    },
    [core, refreshQueue, scheduleSync],
  );

  const recordCount = useCallback(
    async (draft: BinCountDraft) => {
      if (!core) throw new Error('Локальна база ще не відкрита');
      await core.outbox.recordBinCount(draft);
      await refreshQueue();
      scheduleSync();
    },
    [core, refreshQueue, scheduleSync],
  );

  const dismissRejected = useCallback(
    async (id: UUID) => {
      if (!core) return;
      await core.storage.dismissRejected(id);
      await refreshQueue();
    },
    [core, refreshQueue],
  );

  const balances = useMemo(() => {
    if (!core || !warehouse) return new Map<BalanceKey, number>();
    void replicaVersion; // перерахувати після синхронізації
    return localBalances(core.replica.balances(warehouse.id), core.replica.currentCursor, entries);
  }, [core, warehouse, entries, replicaVersion]);

  const value: Ctx = {
    ready: core !== null,
    user,
    warehouse,
    status,
    replica: core?.replica ?? null,
    entries,
    device: core ? { id: core.deviceId, seq: deviceSeq } : null,
    balances,
    replicaVersion,
    login,
    changePassword,
    logout,
    listWarehouses,
    chooseWarehouse,
    syncNow,
    record,
    recordCount,
    dismissRejected,
  };
  return <AppCtx.Provider value={value}>{children}</AppCtx.Provider>;
}
