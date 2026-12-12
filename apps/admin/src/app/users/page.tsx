'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ROLE_NAMES, type GlobalRole, type WarehouseRole } from '@wms/core';
import { Button, Dialog, Field, Notice, PageHeader, Spinner } from '@/components/ui';
import { AdminUsersError, createAccount, listAccounts, resetPassword, setAccountActive, type Account, type IssuedPassword, type NewUser } from '@/lib/admin-users';
import { humanError } from '@/lib/errors';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';
import type { Profile, UserWarehouse, Warehouse } from '@/lib/types';

const dateTime = new Intl.DateTimeFormat('uk-UA', { dateStyle: 'short', timeStyle: 'short' });

/**
 * Користувачі (лише власник). Облікові записи створює, вимикає й скидає паролі серверна функція
 * admin-users (секретний ключ лишається на сервері); ролі на складах пишуться напряму, їх охороняє RLS.
 */
export default function UsersPage() {
  const { access, warehouses, session } = useSession();
  const [profiles, setProfiles] = useState<Profile[]>();
  const [roles, setRoles] = useState<UserWarehouse[]>([]);
  // undefined — ще вантажиться; null — функція недоступна (не розгорнута або немає зв'язку).
  const [accounts, setAccounts] = useState<Account[] | null>();
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [issued, setIssued] = useState<IssuedPassword & { name: string; reset: boolean }>();

  const load = useCallback(async () => {
    const [p, r] = await Promise.all([
      supabase.from('profiles').select('user_id, full_name, global_role, is_active').order('full_name'),
      supabase.from('user_warehouses').select('user_id, warehouse_id, role'),
    ]);
    const err = p.error ?? r.error;
    if (err) return setError(humanError(err));
    setProfiles((p.data ?? []) as Profile[]);
    setRoles((r.data ?? []) as UserWarehouse[]);
    try {
      setAccounts(await listAccounts());
    } catch (e) {
      setAccounts(null);
      if (!(e instanceof AdminUsersError && e.code === 'unavailable')) setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    if (access.canManageUsers) load();
  }, [load, access.canManageUsers]);

  async function change(userId: string, fn: () => PromiseLike<{ error: unknown } | unknown>) {
    setSaving(userId);
    setError(undefined);
    try {
      const res = (await fn()) as { error?: unknown } | undefined;
      if (res && typeof res === 'object' && 'error' in res && res.error) setError(humanError(res.error));
    } catch (e) {
      setError(e instanceof AdminUsersError ? e.message : humanError(e));
    }
    setSaving(undefined);
    await load();
  }

  const functionReady = !!accounts;
  const setGlobal = (p: Profile, role: GlobalRole | null) =>
    change(p.user_id, () => supabase.from('profiles').update({ global_role: role }).eq('user_id', p.user_id));
  // Через функцію: окрім is_active (RLS) ще й бан у Auth, щоб вимкнений не міг оновити сесію.
  // Без функції — лише профіль, як було до неї.
  const setActive = (p: Profile, active: boolean) =>
    change(p.user_id, () =>
      functionReady ? setAccountActive(p.user_id, active) : supabase.from('profiles').update({ is_active: active }).eq('user_id', p.user_id),
    );
  const setWarehouseRole = (userId: string, warehouseId: string, role: WarehouseRole | null) =>
    change(userId, () =>
      role
        ? supabase.from('user_warehouses').upsert({ user_id: userId, warehouse_id: warehouseId, role })
        : supabase.from('user_warehouses').delete().eq('user_id', userId).eq('warehouse_id', warehouseId),
    );
  async function reset(p: Profile, email: string) {
    if (!window.confirm(`Згенерувати новий пароль для ${p.full_name || email}? Старий перестане діяти.`)) return;
    setSaving(p.user_id);
    setError(undefined);
    try {
      const res = await resetPassword(p.user_id);
      setIssued({ ...res, email, name: p.full_name, reset: true });
    } catch (e) {
      setError((e as Error).message);
    }
    setSaving(undefined);
  }

  if (!access.canManageUsers) return <Notice kind="warning">Керування користувачами доступне лише власнику.</Notice>;

  const accountOf = (id: string) => accounts?.find((a) => a.id === id);

  return (
    <>
      <PageHeader title="Користувачі">
        <Button variant="primary" disabled={!functionReady} onClick={() => setCreating(true)}>
          Новий користувач
        </Button>
      </PageHeader>
      {accounts === null ? (
        <Notice kind="warning">
          Серверна функція <span className="mono">admin-users</span> недоступна, тож створення облікових записів і скидання паролів вимкнені; ролі
          призначаються як і раніше. Розгортання описано в README.
        </Notice>
      ) : null}
      {issued ? <IssuedNotice issued={issued} onClose={() => setIssued(undefined)} /> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {!profiles ? (
        <Spinner />
      ) : (
        <div className="table-wrap">
          <table className="grid">
            <thead>
              <tr>
                <th>Ім’я</th>
                <th>Email (логін)</th>
                <th>Останній вхід</th>
                <th>Глобальна роль</th>
                {warehouses.map((w) => (
                  <th key={w.id}>Склад {w.code}</th>
                ))}
                <th>Активний</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {profiles.map((p) => {
                const self = p.user_id === session?.user.id;
                const busy = saving === p.user_id;
                const account = accountOf(p.user_id);
                return (
                  <tr key={p.user_id} className={p.is_active ? undefined : 'inactive'}>
                    <td>
                      {p.full_name || <span className="muted">без імені</span>}
                      {self ? <span className="badge"> ви</span> : null}
                    </td>
                    <td className="mono">{account?.email ?? (self ? session?.user.email : '') ?? ''}</td>
                    <td className="muted">{account?.last_sign_in_at ? dateTime.format(new Date(account.last_sign_in_at)) : account ? 'ще не входив' : ''}</td>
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
                    <td>
                      {account && !self ? (
                        <Button variant="ghost" disabled={busy} onClick={() => reset(p, account.email)}>
                          Скинути пароль
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <NewUserDialog
        open={creating}
        warehouses={warehouses}
        onClose={() => setCreating(false)}
        onCreated={async (res, name) => {
          setCreating(false);
          setIssued({ ...res, name, reset: false });
          await load();
        }}
      />
    </>
  );
}

/** Пароль показується один раз: сервер його не зберігає у відкритому вигляді й повторно не віддасть. */
function IssuedNotice({ issued, onClose }: { issued: IssuedPassword & { name: string; reset: boolean }; onClose(): void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Notice kind="success">
      <div className="issued">
        <div>
          {issued.reset ? 'Новий пароль' : 'Обліковий запис створено'} для <strong>{issued.name}</strong> ({issued.email}).{' '}
          {issued.generated ? 'Пароль:' : 'Пароль заданий вами:'} <span className="mono password">{issued.password}</span>
          <div className="muted">Передайте його користувачеві: повторно цей пароль показати не вийде.</div>
        </div>
        <div className="issued-actions">
          <Button
            onClick={async () => {
              await navigator.clipboard?.writeText(issued.password).catch(() => undefined);
              setCopied(true);
            }}
          >
            {copied ? 'Скопійовано' : 'Копіювати'}
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Закрити
          </Button>
        </div>
      </div>
    </Notice>
  );
}

function NewUserDialog(props: { open: boolean; warehouses: Warehouse[]; onClose(): void; onCreated(res: IssuedPassword, name: string): void }) {
  const empty = (): NewUser => ({ email: '', full_name: '', password: '', global_role: null, warehouses: [] });
  const [form, setForm] = useState<NewUser>(empty);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (props.open) {
      setForm(empty());
      setError(undefined);
    }
  }, [props.open]);

  const roleOn = (warehouseId: string) => form.warehouses.find((w) => w.warehouse_id === warehouseId)?.role ?? '';
  const setRole = (warehouseId: string, role: WarehouseRole | '') =>
    setForm((f) => ({
      ...f,
      warehouses: [...f.warehouses.filter((w) => w.warehouse_id !== warehouseId), ...(role ? [{ warehouse_id: warehouseId, role }] : [])],
    }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (form.password && form.password.length < 8) return setError('Пароль закороткий: потрібно щонайменше 8 символів');
    setBusy(true);
    setError(undefined);
    try {
      const res = await createAccount({ ...form, password: form.password || undefined });
      props.onCreated(res, form.full_name.trim());
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy(false);
  }

  const noAccess = !form.global_role && form.warehouses.length === 0;
  return (
    <Dialog open={props.open} title="Новий користувач" onClose={props.onClose}>
      <form onSubmit={submit} className="form-grid">
        <Field label="Ім’я" hint="Так його бачитимуть у журналі рухів">
          <input value={form.full_name} onChange={(e) => setForm({ ...form, full_name: e.target.value })} required maxLength={120} autoFocus />
        </Field>
        <Field label="Email (логін)" hint="Справжня скринька не обов’язкова: лист не надсилається, напр. kom3@wms.local">
          <input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required autoComplete="off" />
        </Field>
        <Field label="Пароль" hint="Порожнє — згенерувати (12 символів без схожих літер і цифр)">
          <input value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} minLength={8} maxLength={72} autoComplete="new-password" />
        </Field>
        <Field label="Глобальна роль">
          <select value={form.global_role ?? ''} onChange={(e) => setForm({ ...form, global_role: (e.target.value || null) as GlobalRole | null })} aria-label="Глобальна роль нового користувача">
            <option value="">— (лише ролі на складах)</option>
            <option value="sales_manager">{ROLE_NAMES.sales_manager}</option>
            <option value="owner">{ROLE_NAMES.owner}</option>
          </select>
        </Field>
        {props.warehouses.map((w) => (
          <Field key={w.id} label={`Склад ${w.code} · ${w.name}`}>
            <select value={roleOn(w.id)} onChange={(e) => setRole(w.id, e.target.value as WarehouseRole | '')} aria-label={`Роль нового користувача на складі ${w.code}`}>
              <option value="">немає доступу</option>
              <option value="storekeeper">{ROLE_NAMES.storekeeper}</option>
              <option value="warehouse_manager">{ROLE_NAMES.warehouse_manager}</option>
            </select>
          </Field>
        ))}
        {noAccess ? <Notice kind="warning">Без ролі користувач увійде, але нічого не побачить. Роль можна призначити й пізніше.</Notice> : null}
        {error ? <Notice kind="error">{error}</Notice> : null}
        <div className="dialog-footer">
          <Button type="button" variant="ghost" onClick={props.onClose}>
            Скасувати
          </Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? 'Створюю…' : 'Створити'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
