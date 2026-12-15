'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { Button, Field, Notice, PasswordInput } from '@/components/ui';
import { humanError } from '@/lib/errors';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';

export default function LoginPage() {
  const s = useSession();
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (s.status === 'ready') router.replace('/');
  }, [s.status, router]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    setBusy(false);
    if (error)
      setError(
        error.message === 'Invalid login credentials'
          ? 'Невірний email або пароль'
          : error.code === 'user_banned'
            ? 'Обліковий запис вимкнено. Зверніться до власника.'
            : humanError(error),
      );
  }

  return (
    <main className="center">
      <form className="panel stack login" onSubmit={submit}>
        <h1>Вхід в адмінку WMS</h1>
        {error ? <Notice kind="error">{error}</Notice> : null}
        <Field label="Email">
          <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <Field label="Пароль">
          <PasswordInput aria-label="Пароль" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <Button variant="primary" type="submit" disabled={busy}>
          {busy ? 'Вхід…' : 'Увійти'}
        </Button>
      </form>
    </main>
  );
}
