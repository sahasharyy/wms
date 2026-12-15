'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { parseApkName } from '@wms/core';
import { Button, Field, Notice, Spinner } from '@/components/ui';
import { deleteRelease, loadReleases, publishRelease, setReleaseRequired, uploadApk, type AppPlatform, type AppRelease } from '@/lib/app-releases';
import { humanError } from '@/lib/errors';

const date = new Intl.DateTimeFormat('uk-UA', { dateStyle: 'short', timeStyle: 'short' });
const PLATFORM_NAMES: Record<AppPlatform, string> = { android: 'Android', ios: 'iOS' };

export const releaseName = (r: Pick<AppRelease, 'version_name' | 'version_code'>) => (r.version_name ? `${r.version_name} (${r.version_code})` : String(r.version_code));

/** Найновіша версія й мінімальна дозволена для кожної платформи — для позначок у таблиці пристроїв. */
export function releaseSummary(releases: AppRelease[]): Record<AppPlatform, { latest: number | null; min: number | null }> {
  const out: Record<AppPlatform, { latest: number | null; min: number | null }> = { android: { latest: null, min: null }, ios: { latest: null, min: null } };
  for (const r of releases) {
    const s = out[r.platform];
    s.latest = Math.max(s.latest ?? 0, r.version_code);
    if (r.required) s.min = Math.max(s.min ?? 0, r.version_code);
  }
  return out;
}

/** Опубліковані версії застосунку; власник додає нову, позначає обов'язковою або прибирає. */
export function AppReleases({ canPublish, releases, onChanged }: { canPublish: boolean; releases: AppRelease[] | undefined; onChanged(): void }) {
  const [platform, setPlatform] = useState<AppPlatform>('android');
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState('');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [notes, setNotes] = useState('');
  const [required, setRequired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<string>();

  const chooseFile = (f: File | null) => {
    setFile(f);
    const parsed = f ? parseApkName(f.name) : null;
    if (parsed) {
      setCode(String(parsed.version_code));
      setName(parsed.version_name);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(undefined);
    setDone(undefined);
    const versionCode = Number(code);
    if (!Number.isInteger(versionCode) || versionCode <= 0) return setError('Номер збирання — ціле число більше нуля.');
    if (releases?.some((r) => r.platform === platform && r.version_code === versionCode)) return setError(`Збирання ${versionCode} для ${PLATFORM_NAMES[platform]} уже опубліковане.`);
    if (platform === 'android' && !file && !url.trim()) return setError('Оберіть APK-файл або вкажіть посилання на нього.');
    if (platform === 'ios' && !url.trim()) return setError('Вкажіть посилання на TestFlight.');
    if (url.trim() && !url.trim().startsWith('https://')) return setError('Посилання має починатися з https://');
    setBusy(true);
    try {
      const link = platform === 'android' && file ? await uploadApk(file, versionCode) : url.trim();
      await publishRelease({ platform, version_code: versionCode, version_name: name.trim(), url: link, notes: notes.trim(), required });
      setDone(`Опубліковано ${PLATFORM_NAMES[platform]} ${releaseName({ version_code: versionCode, version_name: name.trim() })}. Телефони побачать її протягом години або при наступному відкритті застосунку.`);
      setFile(null);
      setUrl('');
      setCode('');
      setName('');
      setNotes('');
      setRequired(false);
      onChanged();
    } catch (err) {
      setError(humanError(err));
    } finally {
      setBusy(false);
    }
  };

  const act = async (fn: () => Promise<void>) => {
    setError(undefined);
    setDone(undefined);
    setBusy(true);
    try {
      await fn();
      onChanged();
    } catch (err) {
      setError(humanError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="stack" aria-label="Версії застосунку">
      <h2>Версії застосунку</h2>
      <p className="muted">
        Телефон перевіряє нову версію на старті й раз на годину. Звичайна версія лише пропонує оновитись; обов’язкова не дає починати нові операції, доки телефон не оновиться
        (уже збережені операції відправляються далі).
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {done ? <Notice kind="success">{done}</Notice> : null}
      {!releases ? (
        <Spinner />
      ) : releases.length === 0 ? (
        <Notice>Жодної версії ще не опубліковано.</Notice>
      ) : (
        <div className="table-wrap">
          <table className="grid">
            <thead>
              <tr>
                <th>Платформа</th>
                <th>Версія</th>
                <th>Опубліковано</th>
                <th>Що нового</th>
                <th>Обов’язкова</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {releases.map((r) => (
                <tr key={r.id}>
                  <td>{PLATFORM_NAMES[r.platform]}</td>
                  <td>
                    <a href={r.url} target="_blank" rel="noreferrer">
                      {releaseName(r)}
                    </a>
                  </td>
                  <td className="muted">{date.format(new Date(r.created_at))}</td>
                  <td>{r.notes}</td>
                  <td>
                    <input
                      type="checkbox"
                      checked={r.required}
                      disabled={!canPublish || busy}
                      onChange={(e) => act(() => setReleaseRequired(r.id, e.target.checked))}
                      aria-label={`Обов’язкова: ${releaseName(r)}`}
                    />
                  </td>
                  <td>
                    {canPublish ? (
                      <Button
                        variant="ghost"
                        disabled={busy}
                        onClick={() => {
                          if (window.confirm(`Прибрати версію ${releaseName(r)}? Телефони перестануть її пропонувати; сам файл лишиться в сховищі.`)) act(() => deleteRelease(r.id));
                        }}
                      >
                        Прибрати
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {canPublish ? (
        <form className="stack" onSubmit={submit} aria-label="Нова версія">
          <h3>Нова версія</h3>
          <div className="row">
            <Field label="Платформа">
              <select value={platform} onChange={(e) => setPlatform(e.target.value as AppPlatform)}>
                <option value="android">Android (APK)</option>
                <option value="ios">iOS (TestFlight)</option>
              </select>
            </Field>
            {platform === 'android' ? (
              <Field label="APK-файл" hint="Файл зі збирання GitHub Actions; номер і версія підставляться з імені">
                <input type="file" accept=".apk" onChange={(e) => chooseFile(e.target.files?.[0] ?? null)} />
              </Field>
            ) : null}
            <Field label={platform === 'android' ? 'або посилання на APK' : 'Посилання на TestFlight'}>
              <input type="url" value={url} disabled={!!file} onChange={(e) => setUrl(e.target.value)} placeholder="https://" />
            </Field>
          </div>
          <div className="row">
            <Field label="Номер збирання" hint={platform === 'android' ? 'versionCode' : 'Build у TestFlight'}>
              <input inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} />
            </Field>
            <Field label="Версія">
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="0.1.0" />
            </Field>
            <Field label="Що нового">
              <input value={notes} onChange={(e) => setNotes(e.target.value)} />
            </Field>
          </div>
          <label>
            <input type="checkbox" checked={required} onChange={(e) => setRequired(e.target.checked)} /> Обов’язкова: старіші версії не працюватимуть, доки не оновляться
          </label>
          <div>
            <Button variant="primary" type="submit" disabled={busy}>
              {busy ? 'Публікую…' : 'Опублікувати'}
            </Button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

/** Завантаження списку версій для сторінки пристроїв. */
export function useReleases(): { releases: AppRelease[] | undefined; reload(): void; error: string | undefined } {
  const [releases, setReleases] = useState<AppRelease[]>();
  const [error, setError] = useState<string>();
  const reload = useCallback(() => {
    loadReleases().then(setReleases, (e) => setError(humanError(e)));
  }, []);
  useEffect(reload, [reload]);
  return { releases, reload, error };
}
