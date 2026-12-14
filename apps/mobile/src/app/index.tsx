import { ActivityIndicator, Platform, Text, View } from 'react-native';
import { Redirect } from 'expo-router';
import { useApp } from '../state/app';

export default function Index() {
  const { ready, user, warehouse, status } = useApp();
  if (!ready) {
    // Помилка відкриття локальної бази інакше виглядала б як нескінченне завантаження.
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 16 }}>
        {status.lastError ? (
          <>
            <Text style={{ color: '#B91C1C', fontSize: 16, textAlign: 'center' }}>
              Не вдалося відкрити локальну базу: {status.lastError}
            </Text>
            {Platform.OS === 'web' && (
              <Text style={{ color: '#1D4ED8', fontSize: 18 }} onPress={() => globalThis.location?.reload()}>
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
  if (!user) return <Redirect href="/login" />;
  if (user.mustChangePassword) return <Redirect href="/password" />;
  if (!warehouse) return <Redirect href="/warehouse" />;
  return <Redirect href="/scan" />;
}
