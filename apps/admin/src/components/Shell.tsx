'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { ROLE_NAMES } from '@wms/core';
import { useSession } from '@/lib/session';
import { isConfigured } from '@/lib/supabase';
import { Button, Notice, Spinner } from './ui';

/** Веб-версія складського застосунку (сканер камерою в браузері); для гілок збирання підставляє адресу попереднього перегляду. */
export const SKLAD_URL = process.env.NEXT_PUBLIC_SKLAD_URL || 'https://wms-sklad.pages.dev/';

const NAV: Array<{ href: string; title: string; show?: (a: ReturnType<typeof useSession>['access']) => boolean }> = [
  { href: '/', title: 'Огляд' },
  { href: '/stock/', title: 'Залишки' },
  { href: '/products/', title: 'Товари' },
  { href: '/documents/', title: 'Приймання' },
  { href: '/shipments/', title: 'Відвантаження' },
  { href: '/transfers/', title: 'Між складами' },
  { href: '/inventory/', title: 'Інвентаризація' },
  { href: '/discrepancies/', title: 'Розбіжності' },
  { href: '/rejected/', title: 'Відхилені операції', show: (a) => a.canEditCatalog },
  { href: '/history/', title: 'Надходження і вивантаження' },
  { href: '/reports/', title: 'Звіти' },
  { href: '/devices/', title: 'Пристрої', show: (a) => a.canEditCatalog },
  { href: '/plan/', title: 'План складу' },
  { href: '/labels/', title: 'Етикетки' },
  { href: '/warehouses/', title: 'Склади' },
  { href: '/users/', title: 'Користувачі', show: (a) => a.canManageUsers },
];

/** Каркас сторінок: перевірка входу й прав, бічна навігація. Сторінка входу живе поза ним. */
export function Shell({ children }: { children: ReactNode }) {
  const s = useSession();
  const router = useRouter();
  const path = usePathname();
  // Вузький екран (телефон): меню згорнуте у верхню смугу і закривається після переходу.
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => setMenuOpen(false), [path]);

  const mustChange = s.status === 'ready' && !!s.profile?.must_change_password;
  useEffect(() => {
    if (s.status === 'signed-out' && path !== '/login/') router.replace('/login/');
    // Тимчасовий пароль від власника: доки не змінено, інші сторінки недоступні.
    else if (mustChange && path !== '/account/') router.replace('/account/');
  }, [s.status, path, router, mustChange]);

  if (path === '/login/') return <>{children}</>;
  if (!isConfigured) {
    return (
      <main className="center">
        <Notice kind="error">Не задано NEXT_PUBLIC_SUPABASE_URL і NEXT_PUBLIC_SUPABASE_KEY (див. apps/admin/.env.example).</Notice>
      </main>
    );
  }
  if (s.status === 'loading' || s.status === 'signed-out') return <main className="center"><Spinner /></main>;
  if (s.status === 'error') {
    return (
      <main className="center">
        <Notice kind="error">{s.error}</Notice>
        <Button onClick={() => s.reload()}>Спробувати ще раз</Button>
      </main>
    );
  }
  if (mustChange && path !== '/account/') return <main className="center"><Spinner /></main>;
  // Сторінку пароля бачить кожен, хто увійшов, — і комірник, і поки пароль тимчасовий.
  if (path === '/account/' && (mustChange || !s.access.canUseAdmin)) {
    return (
      <main className="center">
        <div className="stack">
          {children}
          <Button variant="ghost" onClick={() => s.signOut()}>
            Вийти
          </Button>
        </div>
      </main>
    );
  }
  if (!s.access.canUseAdmin) {
    return (
      <main className="center">
        <Notice kind="warning">
          Веб-адмінка доступна власнику, завідувачам складу й менеджерам з продажу. Для роботи комірника — мобільний застосунок або
          сканер у браузері телефона.
        </Notice>
        <div className="row">
          <a className="btn btn-primary" href={SKLAD_URL}>
            Відкрити сканер складу
          </a>
          <Link href="/account/">Змінити пароль</Link>
          <Button onClick={() => s.signOut()}>Вийти</Button>
        </div>
      </main>
    );
  }

  const role = s.profile?.global_role
    ? ROLE_NAMES[s.profile.global_role]
    : s.myRoles.some((r) => r.role === 'warehouse_manager')
      ? ROLE_NAMES.warehouse_manager
      : '';
  return (
    <div className="layout">
      <nav className={menuOpen ? 'sidebar open' : 'sidebar'} aria-label="Розділи">
        <div className="sidebar-top">
          <div className="brand">WMS</div>
          <button type="button" className="btn btn-ghost menu-toggle" aria-expanded={menuOpen} onClick={() => setMenuOpen((o) => !o)}>
            {menuOpen ? 'Закрити' : 'Меню'}
          </button>
        </div>
        <ul>
          {NAV.filter((n) => !n.show || n.show(s.access)).map((n) => {
            const active = n.href === '/' ? path === '/' : path.startsWith(n.href);
            return (
              <li key={n.href}>
                <Link href={n.href} className={active ? 'active' : undefined} aria-current={active ? 'page' : undefined}>
                  {n.title}
                </Link>
              </li>
            );
          })}
        </ul>
        <a className="sklad-link" href={SKLAD_URL} target="_blank" rel="noopener">
          Сканер складу ↗
        </a>
        <div className="me">
          <div className="me-name">{s.profile?.full_name || s.session?.user.email}</div>
          <div className="muted">{role}</div>
          <Link href="/account/" className={path.startsWith('/account/') ? 'active' : undefined}>
            Змінити пароль
          </Link>
          <Button variant="ghost" onClick={() => s.signOut()}>
            Вийти
          </Button>
        </div>
      </nav>
      <main className="content">{children}</main>
    </div>
  );
}
