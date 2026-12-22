import type { ReactNode } from 'react';
import { ActivityIndicator, Platform, Text, View } from 'react-native';
import { useApp } from '../state/app';
import { colors } from './ui';

/**
 * Не показує жодного екрана, доки не відкрито локальну базу: у браузері застосунок може стартувати
 * одразу з /scan чи /queue, і без цього екран вирішив би, що користувач не ввійшов.
 */
export function StartupGate({ children }: { children: ReactNode }) {
  const { ready, status } = useApp();
  if (ready) return <>{children}</>;
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 16 }}>
      {status.lastError ? (
        <>
          {/* Помилка відкриття локальної бази інакше виглядала б як нескінченне завантаження. */}
          <Text style={{ color: colors.error, fontSize: 16, textAlign: 'center' }}>Не вдалося відкрити локальну базу: {status.lastError}</Text>
          {Platform.OS === 'web' && (
            <Text style={{ color: colors.primary, fontSize: 18 }} onPress={() => globalThis.location?.reload()}>
              Перезавантажити сторінку
            </Text>
          )}
        </>
      ) : (
        <ActivityIndicator size="large" />
      )}
    </View>
  );
}
