import type { PullResponse, PushBatch, PushResponse, SyncTransport } from '@wms/core';
import { supabase } from './supabase';

/** Помилка, після якої потрібен повторний вхід. Черга при цьому зберігається. */
export class AuthRequiredError extends Error {
  constructor() {
    super('auth_required');
  }
}

function isAuthError(e: { code?: string; message?: string; status?: number } | null): boolean {
  if (!e) return false;
  return e.code === 'PGRST301' || e.code === 'PGRST302' || e.code === '28000' || /jwt|not_authenticated/i.test(e.message ?? '');
}

async function call<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data: session } = await supabase.auth.getSession();
  if (!session.session) throw new AuthRequiredError();
  const { data, error } = await supabase.rpc(fn, args);
  if (error) {
    if (isAuthError(error)) {
      const refreshed = await supabase.auth.refreshSession();
      if (refreshed.error || !refreshed.data.session) throw new AuthRequiredError();
      const retry = await supabase.rpc(fn, args);
      if (retry.error) throw new Error(retry.error.message);
      return retry.data as T;
    }
    throw new Error(error.message);
  }
  return data as T;
}

export const supabaseTransport: SyncTransport = {
  push: (batch: PushBatch) => call<PushResponse>('push_batch', { p_batch: batch }),
  pull: (warehouseId, since, limit) =>
    call<PullResponse>('pull_changes', { p_warehouse_id: warehouseId, p_since: since, p_limit: limit }),
  epoch: () => call<string>('sync_epoch', {}),
};
