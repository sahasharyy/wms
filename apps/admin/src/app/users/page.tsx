'use client';

import { useCallback, useEffect, useState } from 'react';
import { ROLE_NAMES, type GlobalRole, type WarehouseRole } from '@wms/core';
import { Notice, PageHeader, Spinner } from '@/components/ui';
import { humanError } from '@/lib/errors';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';
import type { Profile, UserWarehouse } from '@/lib/types';

/**
 * Ролі користувачів (лише власник). Створення облікових записів потребує Admin API з секретним ключем,
 * якого в браузері бути не може; до появи серверної функції — скрипт scripts/create-test-users.ts або dashboard Supabase.
 */
export default function UsersPage() {
  const { access, warehouses, session } = useSession();
  const [profiles, setProfiles] = useState<Profile[]>();
  const [roles, setRoles] = useState<UserWarehouse[]>([]);
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState<string>();

  const load = useCallback(async () => {
    const [p, r] = await Promise.all([
      supabase.from('profiles').select('user_id, full_name, global_role, is_active').order('full_name'),
      supabase.from('user_warehouses').select('user_id, warehouse_id, role'),
    ]);
    const err = p.error ?? r.error;
    if (err) return setError(humanError(err));
    setProfiles((p.data ?? []) as Profile[]);
    setRoles((r.data ?? []) as UserWarehouse[]);
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function change(userId: string, fn: () => PromiseLike<{ error: unknown }>) {
    setSaving(userId);
    setError(undefined);
    const { error } = await fn();
    setSaving(undefined);
    if (error) setError(humanError(error));
    await load();
  }

  const setGlobal = (p: Profile, role: GlobalRole | null) =>
    change(p.user_id, () => supabase.from('profiles').update({ global_role: role }).eq('user_id', p.user_id));
  const setActive = (p: Profile, active: boolean) =>
    change(p.user_id, () => supabase.from('profiles').update({ is_active: active }).eq('user_id', p.user_id));
  const setWarehouseRole = (userId: string, warehouseId: string, role: WarehouseRole | null) =>
    change(userId, () =>
      role
        ? supabase.from('user_warehouses').upsert({ user_id: userId, warehouse_id: warehouseId, role })
        : supabase.from('user_warehouses').delete().eq('user_id', userId).eq('warehouse_id', warehouseId),
    );

  if (!access.canManageUsers) return <Notice kind="warning">Керування користувачами доступне лише власнику.</Notice>;

  return (
    <>
      <PageHeader title="Користувачі" />
      <Notice>
        Нові облікові записи поки створюються скриптом <span className="mono">npm run users:test</span> або в dashboard Supabase (Authentication → Users); профіль
        з’являється тут автоматично. Ролі й доступ до складів призначаються на цій сторінці.
      </Notice>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {!profiles ? (
        <Spinner />
      ) : (
        <div className="table-wrap">
          <table className="grid">
            <thead>
              <tr>
                <th>Ім’я</th>
                <th>Глобальна роль</th>
                {warehouses.map((w) => (
                  <th key={w.id}>Склад {w.code}</th>
                ))}
                <th>Активний</th>
              </tr>
            </thead>
            <tbody>
              {profiles.map((p) => {
                const self = p.user_id === session?.user.id;
                const busy = saving === p.user_id;
                return (
                  <tr key={p.user_id} className={p.is_active ? undefined : 'inactive'}>
                    <td>
                      {p.full_name || <span className="muted">без імені</span>}
                      {self ? <span className="badge"> ви</span> : null}
                    </td>
                    <td>
                      <select
                        value={p.global_role ?? ''}
                        disabled={busy || self}
                        title={self ? 'Власну роль змінює інший власник — щоб не втратити доступ' : undefined}
                        onChange={(e) => setGlobal(p, (e.target.value || null) as GlobalRole | null)}
                        aria-label={`Глобальна роль: ${p.full_name}`}
                      >
                        <option value="">—</option>
                        <option value="sales_manager">{ROLE_NAMES.sales_manager}</option>
                        <option value="owner">{ROLE_NAMES.owner}</option>
                      </select>
                    </td>
                    {warehouses.map((w) => {
                      const current = roles.find((r) => r.user_id === p.user_id && r.warehouse_id === w.id)?.role ?? '';
                      return (
                        <td key={w.id}>
                          <select
                            value={current}
                            disabled={busy}
                            onChange={(e) => setWarehouseRole(p.user_id, w.id, (e.target.value || null) as WarehouseRole | null)}
                            aria-label={`Роль на складі ${w.code}: ${p.full_name}`}
                          >
                            <option value="">немає доступу</option>
                            <option value="storekeeper">{ROLE_NAMES.storekeeper}</option>
                            <option value="warehouse_manager">{ROLE_NAMES.warehouse_manager}</option>
                          </select>
                        </td>
                      );
                    })}
                    <td>
                      <input type="checkbox" checked={p.is_active} disabled={busy || self} onChange={(e) => setActive(p, e.target.checked)} aria-label={`Активний: ${p.full_name}`} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
