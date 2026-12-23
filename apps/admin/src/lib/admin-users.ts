// Клієнт Edge Function admin-users (supabase/functions/admin-users). Функція сама перевіряє,
// що викликає активний власник; секретний ключ лишається на сервері.
import { FunctionsFetchError, FunctionsHttpError, FunctionsRelayError } from '@supabase/supabase-js';
import type { GlobalRole, WarehouseRole } from '@wms/core';
import { supabase } from './supabase';

export interface Account {
  id: string;
  email: string;
  created_at: string;
  last_sign_in_at: string | null;
  banned: boolean;
}

export interface IssuedPassword {
  user_id: string;
  email?: string;
  password: string;
  generated: boolean;
}

export interface NewUser {
  email: string;
  full_name: string;
  password?: string;
  global_role: GlobalRole | null;
  warehouses: Array<{ warehouse_id: string; role: WarehouseRole }>;
}

const MESSAGES: Record<string, string> = {
  not_authenticated: 'Сесія завершилась — увійдіть знову',
  forbidden: 'Керувати обліковими записами може лише власник',
  email_taken: 'Користувач з таким email уже існує',
  weak_password: 'Пароль закороткий: потрібно щонайменше 8 символів',
  user_not_found: 'Користувача не знайдено',
  self_change: 'Власний обліковий запис вимикає інший власник',
};

export class AdminUsersError extends Error {
  constructor(
    message: string,
    /** Код помилки функції або 'unavailable', якщо функцію не розгорнуто чи немає зв'язку. */
    readonly code: string,
  ) {
    super(message);
  }
}

async function call<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke<T>('admin-users', { body });
  if (!error) return data as T;
  if (error instanceof FunctionsHttpError) {
    const res = error.context as Response;
    const payload = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    if (res.status === 404 && !payload.error) throw new AdminUsersError('Серверну функцію admin-users не розгорнуто', 'unavailable');
    const code = payload.error ?? 'server_error';
    throw new AdminUsersError(MESSAGES[code] ?? payload.message ?? `Помилка ${res.status}`, code);
  }
  if (error instanceof FunctionsFetchError || error instanceof FunctionsRelayError) {
    throw new AdminUsersError('Серверна функція admin-users недоступна', 'unavailable');
  }
  throw new AdminUsersError(error.message, 'server_error');
}

export const listAccounts = () => call<{ users: Account[] }>({ action: 'list' }).then((r) => r.users);
export const createAccount = (user: NewUser) => call<IssuedPassword>({ action: 'create', ...user });
export const resetPassword = (userId: string, password?: string) => call<IssuedPassword>({ action: 'reset_password', user_id: userId, password });
export const setAccountActive = (userId: string, active: boolean) => call<{ user_id: string; active: boolean }>({ action: 'set_active', user_id: userId, active });
