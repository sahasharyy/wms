import { useEffect } from 'react';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { StartupGate } from '../components/startup-gate';
import { AppUpdateProvider } from '../lib/app-update';
import { startWebOffline } from '../lib/web-offline';
import { AppProvider } from '../state/app';

export default function RootLayout() {
  useEffect(startWebOffline, []);
  return (
    <SafeAreaProvider>
      <AppProvider>
        <AppUpdateProvider>
          <StatusBar style="dark" />
          <StartupGate>
            <Stack screenOptions={{ headerTitleStyle: { fontSize: 18 } }}>
              <Stack.Screen name="index" options={{ headerShown: false }} />
              <Stack.Screen name="login" options={{ title: 'Вхід', headerBackVisible: false }} />
              <Stack.Screen name="warehouse" options={{ title: 'Вибір складу' }} />
              <Stack.Screen name="scan" options={{ headerShown: false }} />
              <Stack.Screen name="queue" options={{ title: 'Черга операцій' }} />
              <Stack.Screen name="inventory" options={{ title: 'Інвентаризація' }} />
              <Stack.Screen name="password" options={{ title: 'Зміна пароля' }} />
              <Stack.Screen name="gate" options={{ title: 'Гейт 1: навантаження' }} />
            </Stack>
          </StartupGate>
        </AppUpdateProvider>
      </AppProvider>
    </SafeAreaProvider>
  );
}
