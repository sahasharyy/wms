'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Session } from '@supabase/supabase-js';
import { adminAccess, type AdminAccess } from '@wms/core';
import { supabase } from './supabase';
import { humanError } from './errors';
import type { Profile, UserWarehouse, Warehouse } from './types';

interface SessionState {
  status: 'loading' | 'signed-out' | 'ready' | 'error';
  error?: string;
  session: Session | null;
  profile: Profile | null;
  myRoles: UserWarehouse[];
  /** Склади, які користувач бачить (RLS: усі для глобальних ролей, інакше свої). */
  /** Склади, з якими користувач працює (видимі йому за RLS): для власника й менеджера з продажу — усі. */
  warehouses: Warehouse[];
  access: AdminAccess;
  reload(): Promise<void>;
  signOut(): Promise<void>;
}

const NO_ACCESS = adminAccess({ globalRole: null, isActive: false, warehouseRoles: [] });
const SessionContext = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [status, setStatus] = useState<SessionState['status']>('loading');
  const [error, setError] = useState<string>();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [myRoles, setMyRoles] = useState<UserWarehouse[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);

  const load = useCallback(async (s: Session | null) => {
    setSession(s);
    if (!s) {
      setStatus('signed-out');
      setProfile(null);
      return;
    }
    try {
      const uid = s.user.id;
      const [p, r, w] = await Promise.all([
        supabase.from('profiles').select('user_id, full_name, global_role, is_active, must_change_password').eq('user_id', uid).maybeSingle<Profile>(),
        supabase.from('user_warehouses').select('user_id, warehouse_id, role').eq('user_id', uid),
        supabase.from('warehouses').select('id, code, name, address, layout_width_m, layout_height_m, is_active').order('code'),
      ]);
      const failed = p.error ?? r.error ?? w.error;
      if (failed) throw failed;
      const roles = (r.data ?? []) as UserWarehouse[];
      // Назви всіх складів видно кожному (RLS), але працювати можна лише з тими, які користувач бачить:
      // глобальні ролі — усі, решта — склади зі своєю роллю (дзеркало can_read_warehouse).
      const readsAll = !!p.data?.is_active && !!p.data.global_role;
      const mine = new Set(roles.map((x) => x.warehouse_id));
      setProfile(p.data);
      setMyRoles(roles);
      setWarehouses(((w.data ?? []) as Warehouse[]).filter((x) => readsAll || mine.has(x.id)));
      setStatus('ready');
    } catch (e) {
      setError(humanError(e));
      setStatus('error');
    }
  }, []);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => load(data.session));
    const { data } = supabase.auth.onAuthStateChange((event, s) => {
      // TOKEN_REFRESHED не змінює ролей; перечитуємо лише при вході й виході.
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT') load(s);
      else setSession(s);
    });
    return () => data.subscription.unsubscribe();
  }, [load]);

  const access = useMemo(
    () =>
      profile
        ? adminAccess({
            globalRole: profile.global_role,
            isActive: profile.is_active,
            warehouseRoles: myRoles.map((r) => ({ warehouseId: r.warehouse_id, role: r.role })),
          })
        : NO_ACCESS,
    [profile, myRoles],
  );

  const value = useMemo<SessionState>(
    () => ({
      status,
      error,
      session,
      profile,
      myRoles,
      warehouses,
      access,
      reload: () => load(session),
      signOut: async () => {
        await supabase.auth.signOut();
      },
    }),
    [status, error, session, profile, myRoles, warehouses, access, load],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionState {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession поза SessionProvider');
  return ctx;
}
