import { useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput } from 'react-native';
import { router } from 'expo-router';
import { passwordProblem, passwordText } from '@wms/core';
import { BigButton, ShowPasswordToggle, colors } from '../components/ui';
import { useApp } from '../state/app';

/**
 * Зміна власного пароля. Якщо пароль видав власник (mustChangePassword), це єдиний доступний
 * екран після входу: звідси — лише змінити пароль або вийти.
 */
export default function PasswordScreen() {
  const { user, warehouse, changePassword, logout } = useApp();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [shown, setShown] = useState(false);
  const forced = !!user?.mustChangePassword;

  const submit = async () => {
    setError(null);
    setDone(false);
    const problem = passwordProblem(current, next, repeat);
    if (problem) return setError(problem);
    setBusy(true);
    try {
      await changePassword(current, next);
      setCurrent('');
      setNext('');
      setRepeat('');
      setDone(true);
      if (forced) router.replace(warehouse ? '/scan' : '/warehouse');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const leave = async () => {
    try {
      await logout(false);
      router.replace('/login');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg.startsWith('pending:') ? 'На телефоні є невідправлені операції — спершу змініть пароль і дочекайтеся синхронізації.' : msg);
    }
  };

  return (
    <KeyboardAvoidingView style={s.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={s.form} keyboardShouldPersistTaps="handled">
        <Text style={s.muted}>{user?.email}</Text>
        {forced && <Text style={s.warn}>{passwordText.mustChange}</Text>}
        <Text style={s.muted}>Зміна пароля потребує мережі.</Text>
        <TextInput
          style={s.input}
          value={current}
          onChangeText={setCurrent}
          placeholder={passwordText.current}
          accessibilityLabel={passwordText.current}
          secureTextEntry={!shown}
          autoCapitalize="none"
          autoCorrect={false}
          textContentType="password"
        />
        <TextInput
          style={s.input}
          value={next}
          onChangeText={setNext}
          placeholder={passwordText.next}
          accessibilityLabel={passwordText.next}
          secureTextEntry={!shown}
          autoCapitalize="none"
          autoCorrect={false}
          textContentType="newPassword"
        />
        <TextInput
          style={s.input}
          value={repeat}
          onChangeText={setRepeat}
          placeholder={passwordText.repeat}
          accessibilityLabel={passwordText.repeat}
          secureTextEntry={!shown}
          autoCapitalize="none"
          autoCorrect={false}
          textContentType="newPassword"
          onSubmitEditing={submit}
        />
        <ShowPasswordToggle shown={shown} onToggle={() => setShown((v) => !v)} />
        <Text style={s.muted}>Щонайменше 8 символів; краще — фраза з кількох слів.</Text>
        {error && <Text style={s.error}>{error}</Text>}
        {done && <Text style={s.ok}>{passwordText.done}</Text>}
        <BigButton title={passwordText.submit} onPress={submit} busy={busy} disabled={!current || !next || !repeat} />
        {forced && <BigButton title="Вийти" variant="secondary" onPress={() => void leave()} />}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  form: { padding: 20, gap: 12 },
  input: {
    minHeight: 56,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    paddingHorizontal: 14,
    fontSize: 18,
  },
  muted: { color: colors.muted, fontSize: 15 },
  error: { color: colors.error, fontSize: 16 },
  ok: { color: colors.ok, fontSize: 16, fontWeight: '600' },
  warn: { color: colors.warn, fontSize: 16, fontWeight: '600' },
});
