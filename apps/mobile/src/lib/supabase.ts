import { AppState } from 'react-native';
import { createClient } from '@supabase/supabase-js';
import kvStore from 'expo-sqlite/kv-store';

const url = process.env.EXPO_PUBLIC_SUPABASE_URL ?? '';
const key = process.env.EXPO_PUBLIC_SUPABASE_KEY ?? '';

export const isConfigured = url.startsWith('http') && key.length > 0;

/**
 * Сесія зберігається в SQLite-сховищі ключ-значення на пристрої.
 * Прострочений токен без мережі не розлогінює: застосунок працює далі,
 * токен оновиться, коли з'явиться зв'язок.
 */
export const supabase = createClient(isConfigured ? url : 'http://localhost:54321', isConfigured ? key : 'not-configured', {
  auth: {
    storage: kvStore,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
  },
});

AppState.addEventListener('change', (state) => {
  if (state === 'active') supabase.auth.startAutoRefresh();
  else supabase.auth.stopAutoRefresh();
});
