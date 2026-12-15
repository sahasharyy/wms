import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState, Linking, Platform, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import * as Application from 'expo-application';
import kvStore from 'expo-sqlite/kv-store';
import { appUpdateDue, appUpdateNotice, type AppPlatform, type AppUpdateCheck, type AppUpdateNotice, type StoredAppUpdate } from '@wms/core';
import { BigButton, colors } from '../components/ui';
import { useApp } from '../state/app';
import { supabase } from './supabase';

const STORE_KEY = 'wms.app_update';
const POLL_MS = 5 * 60 * 1000;

/** Номер збирання (Android versionCode, iOS buildNumber); у вебі й Expo Go — немає, перевірка вимкнена. */
function currentBuild(): { platform: AppPlatform; code: number; name: string } | null {
  if (Platform.OS !== 'android' && Platform.OS !== 'ios') return null;
  const code = Number(Application.nativeBuildVersion);
  if (!Number.isInteger(code) || code <= 0) return null;
  return { platform: Platform.OS, code, name: Application.nativeApplicationVersion ?? '' };
}

function readStored(): StoredAppUpdate | null {
  try {
    const raw = kvStore.getItemSync(STORE_KEY);
    return raw ? (JSON.parse(raw) as StoredAppUpdate) : null;
  } catch {
    return null;
  }
}

const UpdateCtx = createContext<AppUpdateNotice>({ level: 'none' });

/** Обов'язкова версія чи пропозиція оновитись — для екранів операцій. */
export function useAppUpdate(): AppUpdateNotice {
  return useContext(UpdateCtx);
}

/**
 * Питає сервер (app_update_check) на старті, при поверненні в застосунок і раз на годину.
 * Відповідь зберігається на телефоні: обов'язкове оновлення діє і без мережі.
 */
export function AppUpdateProvider({ children }: { children: ReactNode }) {
  const { user, device } = useApp();
  const build = useMemo(currentBuild, []);
  // У браузері перевірки версії немає — і сховище ключ-значення (окрема SQLite-база) не чіпаємо.
  const [stored, setStored] = useState<StoredAppUpdate | null>(() => (build ? readStored() : null));
  const busy = useRef(false);
  const deviceId = device?.id ?? null;

  const check = useCallback(
    async (force: boolean) => {
      if (!build || !user || busy.current) return;
      if (!force && !appUpdateDue(readStored(), build.code, new Date())) return;
      busy.current = true;
      try {
        const { data, error } = await supabase.rpc('app_update_check', {
          p_device_id: deviceId,
          p_platform: build.platform,
          p_version_code: build.code,
          p_version_name: build.name,
        });
        if (error) return;
        const next: StoredAppUpdate = { check: data as AppUpdateCheck, version_code: build.code, checked_at: new Date().toISOString() };
        kvStore.setItemSync(STORE_KEY, JSON.stringify(next));
        setStored(next);
      } catch {
        // Без мережі — спробуємо наступного разу; збережена відповідь діє далі.
      } finally {
        busy.current = false;
      }
    },
    [build, user, deviceId],
  );

  useEffect(() => {
    void check(true);
    const timer = setInterval(() => void check(false), POLL_MS);
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'active') void check(false);
    });
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [check]);

  const notice = useMemo(() => (build ? appUpdateNotice(stored, build.code, build.platform) : ({ level: 'none' } as const)), [stored, build]);
  return <UpdateCtx.Provider value={notice}>{children}</UpdateCtx.Provider>;
}

const open = (url: string) => void Linking.openURL(url);

/** Смуга «доступна нова версія» над екраном операцій. */
export function UpdateBanner() {
  const notice = useAppUpdate();
  if (notice.level !== 'available') return null;
  return (
    <View style={s.banner}>
      <Text style={s.bannerTitle} onPress={() => open(notice.url)} accessibilityRole="link">
        {notice.title} — {notice.action.toLowerCase()}
      </Text>
    </View>
  );
}

/** Повноекранний блок замість операцій, коли версія застаріла. */
export function UpdateGate({ children }: { children: ReactNode }) {
  const notice = useAppUpdate();
  if (notice.level !== 'required') return <>{children}</>;
  return (
    <View style={s.gate}>
      <Text style={s.gateTitle}>{notice.title}</Text>
      <Text style={s.gateText}>{notice.detail}</Text>
      <BigButton title={notice.action} onPress={() => open(notice.url)} />
      <BigButton title="Черга операцій" variant="secondary" onPress={() => router.push('/queue')} />
    </View>
  );
}

const s = StyleSheet.create({
  banner: { backgroundColor: colors.warnBg, paddingHorizontal: 14, paddingVertical: 8 },
  bannerTitle: { color: colors.warn, fontWeight: '700' },
  gate: { flex: 1, justifyContent: 'center', padding: 24, gap: 16, backgroundColor: colors.bg },
  gateTitle: { fontSize: 22, fontWeight: '700', color: colors.text },
  gateText: { fontSize: 16, color: colors.text, lineHeight: 22 },
});
