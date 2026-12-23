import { useState } from 'react';
import { KeyboardAvoidingView, Platform, StyleSheet, Text, TextInput, View } from 'react-native';
import { router } from 'expo-router';
import { BigButton, ShowPasswordToggle, colors } from '../components/ui';
import { isConfigured } from '../lib/supabase';
import { useApp } from '../state/app';

export default function Login() {
  const { login, user, warehouse, status } = useApp();
  const [email, setEmail] = useState(user?.email ?? '');
  const [password, setPassword] = useState('');
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const me = await login(email, password);
      if (me.mustChangePassword) router.replace('/password');
      else router.replace(warehouse && user?.email === email.trim() ? '/scan' : '/warehouse');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView style={s.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={s.form}>
        <Text style={s.title}>WMS Склад</Text>
        {!isConfigured && (
          <Text style={s.error}>
            Сервер не налаштовано. Задайте EXPO_PUBLIC_SUPABASE_URL і EXPO_PUBLIC_SUPABASE_KEY у apps/mobile/.env.
          </Text>
        )}
        {status.needsLogin && <Text style={s.warn}>Сесія завершилась. Увійдіть знову — невідправлені операції збережено.</Text>}
        <Text style={s.note}>Вхід потребує мережі. Після входу застосунок працює і без неї.</Text>
        <TextInput
          style={s.input}
          value={email}
          onChangeText={setEmail}
          placeholder="Email"
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
          textContentType="username"
        />
        <TextInput
          style={s.input}
          value={password}
          onChangeText={setPassword}
          placeholder="Пароль"
          secureTextEntry={!shown}
          autoCapitalize="none"
          autoCorrect={false}
          textContentType="password"
          onSubmitEditing={submit}
        />
        <ShowPasswordToggle shown={shown} onToggle={() => setShown((v) => !v)} />
        {error && <Text style={s.error}>{error}</Text>}
        <BigButton title="Увійти" onPress={submit} busy={busy} disabled={!isConfigured || !email || !password} />
      </View>
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg, justifyContent: 'center' },
  form: { padding: 20, gap: 12 },
  title: { fontSize: 28, fontWeight: '700', color: colors.text, marginBottom: 8 },
  note: { color: colors.muted, fontSize: 15 },
  input: {
    minHeight: 56,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    paddingHorizontal: 14,
    fontSize: 18,
  },
  error: { color: colors.error, fontSize: 16 },
  warn: { color: colors.warn, fontSize: 16, fontWeight: '600' },
});
