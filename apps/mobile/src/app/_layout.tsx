import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AppUpdateProvider } from '../lib/app-update';
import { AppProvider } from '../state/app';

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <AppProvider>
        <AppUpdateProvider>
          <StatusBar style="dark" />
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
        </AppUpdateProvider>
      </AppProvider>
    </SafeAreaProvider>
  );
}
