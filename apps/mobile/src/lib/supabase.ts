import { AppState, Platform } from 'react-native';
import { createClient } from '@supabase/supabase-js';
import kvStore from 'expo-sqlite/kv-store';

const url = process.env.EXPO_PUBLIC_SUPABASE_URL ?? '';
const key = process.env.EXPO_PUBLIC_SUPABASE_KEY ?? '';

export const isConfigured = url.startsWith('http') && key.length > 0;

/**
 * Сесія зберігається в SQLite-сховищі ключ-значення на пристрої; у браузері — в localStorage:
 * друга SQLite-база в тому ж воркері expo-sqlite, яку ще й читають синхронно, конфліктувала з
 * локальною базою складу («cannot start a transaction within a transaction» у Safari).
 * Прострочений токен без мережі не розлогінює: застосунок працює далі,
 * токен оновиться, коли з'явиться зв'язок.
 */
export const supabase = createClient(isConfigured ? url : 'http://localhost:54321', isConfigured ? key : 'not-configured', {
  auth: {
    storage: Platform.OS === 'web' ? globalThis.localStorage : kvStore,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
  },
});

AppState.addEventListener('change', (state) => {
  if (state === 'active') supabase.auth.startAutoRefresh();
  else supabase.auth.stopAutoRefresh();
});
