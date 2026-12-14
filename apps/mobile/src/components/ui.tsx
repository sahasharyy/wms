import type { ReactNode } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { router } from 'expo-router';
import { uk } from '@wms/core';
import { useApp } from '../state/app';

export const colors = {
  bg: '#F4F5F7',
  card: '#FFFFFF',
  text: '#111827',
  muted: '#6B7280',
  primary: '#1D4ED8',
  ok: '#15803D',
  okBg: '#DCFCE7',
  error: '#B91C1C',
  errorBg: '#FEE2E2',
  warn: '#B45309',
  warnBg: '#FEF3C7',
  border: '#E5E7EB',
};

/** Основні кнопки ≥ 56 px заввишки — для роботи в рукавицях. */
export function BigButton({
  title,
  onPress,
  variant = 'primary',
  disabled,
  busy,
  style,
}: {
  title: string;
  onPress: () => void;
  variant?: 'primary' | 'secondary' | 'danger';
  disabled?: boolean;
  busy?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const bg = variant === 'primary' ? colors.primary : variant === 'danger' ? colors.error : colors.card;
  const fg = variant === 'secondary' ? colors.text : '#fff';
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={disabled || busy}
      style={({ pressed }) => [
        s.button,
        { backgroundColor: bg, opacity: disabled ? 0.4 : pressed ? 0.8 : 1 },
        variant === 'secondary' && s.secondary,
        style,
      ]}
    >
      {busy ? <ActivityIndicator color={fg} /> : <Text style={[s.buttonText, { color: fg }]}>{title}</Text>}
    </Pressable>
  );
}

export function Card({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return <View style={[s.card, style]}>{children}</View>;
}

const time = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' }) : '—';

/** Постійний індикатор стану: онлайн / офлайн / черга / «станом на». */
export function StatusBanner() {
  const { status } = useApp();
  const bg = status.needsLogin || status.clockWarning ? colors.warnBg : status.online ? colors.okBg : colors.errorBg;
  return (
    <Pressable onPress={() => router.push(status.needsLogin ? '/login' : '/queue')} style={[s.banner, { backgroundColor: bg }]}>
      <View style={s.bannerRow}>
        <Text style={s.bannerStrong}>
          {status.online ? uk.syncStatus.online : uk.syncStatus.offline}
          {status.syncing ? ' · синхронізація…' : ''}
        </Text>
        <Text style={[s.bannerText, s.bannerRight]}>
          {status.pending > 0 ? uk.syncStatus.pending(status.pending) : 'Усе відправлено'}
          {status.rejected > 0 ? ` · відхилено: ${status.rejected}` : ''}
        </Text>
      </View>
      <Text style={s.bannerText}>Залишки {uk.syncStatus.asOf(time(status.lastSyncAt))}</Text>
      {status.needsLogin && <Text style={s.bannerWarn}>Увійдіть знову, щоб відправити чергу. Операції збережено.</Text>}
      {status.clockWarning && <Text style={s.bannerWarn}>{uk.syncStatus.clockWarning}</Text>}
    </Pressable>
  );
}

const s = StyleSheet.create({
  button: { minHeight: 56, borderRadius: 12, paddingHorizontal: 18, alignItems: 'center', justifyContent: 'center' },
  secondary: { borderWidth: 1, borderColor: colors.border },
  buttonText: { fontSize: 18, fontWeight: '600' },
  card: { backgroundColor: colors.card, borderRadius: 14, padding: 14, gap: 8 },
  banner: { paddingHorizontal: 14, paddingVertical: 8, gap: 2 },
  bannerRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 },
  bannerStrong: { fontWeight: '700', color: colors.text, flexShrink: 1 },
  bannerText: { color: colors.text },
  bannerRight: { flexShrink: 1, textAlign: 'right' },
  bannerWarn: { color: colors.warn, fontWeight: '600' },
});

/**
 * «Показати пароль» / «Сховати пароль» під полями пароля: видно, що саме введено.
 * Збережений пароль показати неможливо — сервер зберігає лише його хеш.
 */
export function ShowPasswordToggle({ shown, onToggle }: { shown: boolean; onToggle: () => void }) {
  return (
    <Pressable accessibilityRole="switch" accessibilityState={{ checked: shown }} onPress={onToggle} hitSlop={12} style={{ paddingVertical: 6 }}>
      <Text style={{ color: colors.primary, fontSize: 16, fontWeight: '600' }}>{shown ? 'Сховати пароль' : 'Показати пароль'}</Text>
    </Pressable>
  );
}
