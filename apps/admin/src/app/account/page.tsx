'use client';

import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { passwordErrorText, passwordProblem, passwordText } from '@wms/core';
import { Button, Field, Notice, PasswordInput } from '@/components/ui';
import { resetPassword } from '@/lib/admin-users';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';

/**
 * Зміна власного пароля. Поточний пароль перевіряється повторним входом, потім Supabase Auth
 * задає новий; password_changed() знімає позначку «тимчасовий пароль від власника».
 */
export default function AccountPage() {
  const s = useSession();
  const router = useRouter();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState(false);
  const email = s.session?.user.email ?? '';
  const mustChange = !!s.profile?.must_change_password;
  const [issued, setIssued] = useState<string>();

  /** Власник забув поточний пароль: новий генерує серверна функція, він одразу стає «поточним» у формі. */
  async function forgot() {
    const uid = s.session?.user.id;
    if (!uid || !window.confirm('Згенерувати новий пароль? Поточний перестане діяти, зокрема й у сканері складу.')) return;
    setError(undefined);
    setDone(false);
    setBusy(true);
    try {
      const res = await resetPassword(uid);
      setIssued(res.password);
      setCurrent(res.password);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(undefined);
    setDone(false);
    const problem = passwordProblem(current, next, repeat);
    if (problem) return setError(problem);
    setBusy(true);
    try {
      const check = await supabase.auth.signInWithPassword({ email, password: current });
      if (check.error) return setError(passwordErrorText(check.error));
      const upd = await supabase.auth.updateUser({ password: next });
      if (upd.error) return setError(passwordErrorText(upd.error));
      const flag = await supabase.rpc('password_changed');
      if (flag.error) return setError(passwordErrorText(flag.error));
      setCurrent('');
      setNext('');
      setRepeat('');
      setDone(true);
      setIssued(undefined);
      await s.reload();
      if (mustChange) router.replace('/');
    } catch (err) {
      setError(passwordErrorText(err as { message?: string }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel stack login" onSubmit={submit} aria-label={passwordText.title}>
      <h1>{passwordText.title}</h1>
      <div className="muted">{email}</div>
      {mustChange ? <Notice kind="warning">{passwordText.mustChange}</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {done ? <Notice kind="success">{passwordText.done}</Notice> : null}
      {issued ? (
        <Notice kind="warning">
          Новий пароль: <span className="mono password">{issued}</span> — він уже діє і підставлений у «Поточний пароль». Задайте нижче свій і натисніть
          «{passwordText.submit}»; або запишіть цей.
        </Notice>
      ) : null}
      {/* Прихований логін — щоб менеджер паролів браузера знав, для якого облікового запису новий пароль. */}
      <input type="email" autoComplete="username" value={email} readOnly hidden />
      <Field label={passwordText.current}>
        <PasswordInput aria-label={passwordText.current} autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)} />
      </Field>
      <Field label={passwordText.next} hint="Щонайменше 8 символів; краще — фраза з кількох слів">
        <PasswordInput aria-label={passwordText.next} autoComplete="new-password" required value={next} onChange={(e) => setNext(e.target.value)} />
      </Field>
      <Field label={passwordText.repeat}>
        <PasswordInput aria-label={passwordText.repeat} autoComplete="new-password" required value={repeat} onChange={(e) => setRepeat(e.target.value)} />
      </Field>
      <Button variant="primary" type="submit" disabled={busy}>
        {busy ? 'Змінюю…' : passwordText.submit}
      </Button>
      {s.access.canManageUsers && !mustChange ? (
        <div className="stack" style={{ gap: '0.35rem' }}>
          <Button variant="ghost" onClick={forgot} disabled={busy}>
            Забули поточний пароль?
          </Button>
          <span className="field-hint">
            Збережений пароль показати неможливо (сервер зберігає лише його хеш), але власник може згенерувати собі новий — він одразу підставиться в
            «Поточний пароль». Іншим користувачам пароль скидає власник на сторінці «Користувачі».
          </span>
        </div>
      ) : null}
    </form>
  );
}
