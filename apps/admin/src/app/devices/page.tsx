'use client';

import { useEffect, useState } from 'react';
import { DEVICE_CLOCK_LIMIT_MS, clockSkewText } from '@wms/core';
import { Notice, PageHeader, Spinner, fmt } from '@/components/ui';
import { AppReleases, releaseSummary, useReleases } from '@/components/AppReleases';
import { loadDevices, type DeviceRow } from '@/lib/reports';
import { useSession } from '@/lib/session';
import { humanError } from '@/lib/errors';

const date = new Intl.DateTimeFormat('uk-UA', { dateStyle: 'short', timeStyle: 'short' });
const SERVER_DEVICE = '00000000-0000-4000-8000-000000000001';

/** Телефони, що синхронізувались: хто на них входив, коли востаннє, чи правильний годинник, яка версія застосунку; версії застосунку. */
export default function DevicesPage() {
  const [rows, setRows] = useState<DeviceRow[]>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    loadDevices().then((r) => setRows(r.filter((d) => d.id !== SERVER_DEVICE)), (e) => setError(humanError(e)));
  }, []);
  const { profile } = useSession();
  const { releases, reload: reloadReleases, error: releasesError } = useReleases();
  const summary = releaseSummary(releases ?? []);
  const versionBadge = (d: DeviceRow) => {
    if (!d.app_platform || d.app_version_code === null) return <span className="muted">—</span>;
    const s = summary[d.app_platform];
    const text = `${d.app_platform === 'ios' ? 'iOS' : 'Android'} ${d.app_version_name ? `${d.app_version_name} (${d.app_version_code})` : d.app_version_code}`;
    if (s.min !== null && d.app_version_code < s.min) return <span className="badge badge-error" title="Нижче обов’язкової версії: нові операції заблоковано">{text} · застаріла</span>;
    if (s.latest !== null && d.app_version_code < s.latest) return <span className="badge badge-line-partial" title="Є новіша версія">{text} · є новіша</span>;
    return text;
  };
  const wrongClock = (rows ?? []).filter((d) => d.last_clock_skew_ms !== null && Math.abs(d.last_clock_skew_ms) > DEVICE_CLOCK_LIMIT_MS);

  return (
    <>
      <PageHeader title="Пристрої" />
      <p className="muted">
        Розбіжність годинника сервер вимірює під час кожної синхронізації. Порядок операцій від неї не залежить, але час у звітах та інвентаризації береться з телефона — тож
        годинник понад 5 хвилин від точного треба виправити в налаштуваннях телефона.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {wrongClock.length ? (
        <Notice kind="warning">
          Неправильний час на {fmt.format(wrongClock.length)} {wrongClock.length === 1 ? 'пристрої' : 'пристроях'}: {wrongClock.map((d) => d.name || d.id.slice(0, 8)).join(', ')}.
        </Notice>
      ) : null}
      {!rows ? (
        <Spinner />
      ) : rows.length === 0 ? (
        <Notice>Жоден телефон ще не синхронізувався.</Notice>
      ) : (
        <div className="table-wrap">
          <table className="grid">
            <thead>
              <tr>
                <th>Пристрій</th>
                <th>Остання синхронізація</th>
                <th>Годинник</th>
                <th>Застосунок</th>
                <th>Хто входив</th>
                <th className="num">Відхилено операцій</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((d) => {
                const bad = d.last_clock_skew_ms !== null && Math.abs(d.last_clock_skew_ms) > DEVICE_CLOCK_LIMIT_MS;
                return (
                  <tr key={d.id}>
                    <td>
                      {d.name || 'Без назви'} <span className="muted mono">{d.id.slice(0, 8)}</span>
                    </td>
                    <td className="muted">{d.last_seen_at ? date.format(new Date(d.last_seen_at)) : '—'}</td>
                    <td>{bad ? <span className="badge badge-error">{clockSkewText(d.last_clock_skew_ms)}</span> : clockSkewText(d.last_clock_skew_ms)}</td>
                    <td>{versionBadge(d)}</td>
                    <td>{d.users.join(', ')}</td>
                    <td className="num">{d.rejected ? fmt.format(d.rejected) : ''}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {releasesError ? <Notice kind="error">{releasesError}</Notice> : null}
      <AppReleases canPublish={profile?.global_role === 'owner' && profile.is_active} releases={releases} onChanged={reloadReleases} />
    </>
  );
}
