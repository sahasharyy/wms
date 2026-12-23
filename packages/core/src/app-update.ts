// Оновлення мобільного застосунку: що показати за відповіддю RPC app_update_check.
// Сервер знає опубліковані версії; рішення «показати / заблокувати» — тут, щоб його можна було перевірити тестом.

export type AppPlatform = 'android' | 'ios';

export interface AppUpdateCheck {
  latest: { version_code: number; version_name: string; url: string; notes: string; created_at: string } | null;
  min_version_code: number | null;
  update_available: boolean;
  update_required: boolean;
}

/** Остання відповідь сервера разом із версією, для якої її отримано (після оновлення стара відповідь не діє). */
export interface StoredAppUpdate {
  check: AppUpdateCheck;
  version_code: number;
  checked_at: string;
}

export type AppUpdateNotice =
  | { level: 'none' }
  | { level: 'available' | 'required'; title: string; detail: string; action: string; url: string };

export const APP_UPDATE_INTERVAL_MS = 60 * 60 * 1000;

export const appUpdateText = {
  availableTitle: (name: string) => `Доступна нова версія ${name}`,
  requiredTitle: 'Ця версія застосунку застаріла',
  requiredDetail: 'Нові операції — після оновлення. Уже збережені операції відправляються далі.',
  androidAction: 'Завантажити APK',
  iosAction: 'Відкрити TestFlight',
  androidHint: 'Після завантаження відкрийте файл і підтвердьте встановлення поверх поточної версії — дані на телефоні збережуться.',
};

/**
 * Що показати користувачу. Відповідь, отримана для іншої (старішої) версії, ігнорується:
 * після встановлення оновлення застосунок не має блокувати себе до наступної перевірки.
 */
export function appUpdateNotice(stored: StoredAppUpdate | null, currentCode: number, platform: AppPlatform): AppUpdateNotice {
  if (!stored || stored.version_code !== currentCode) return { level: 'none' };
  const { check } = stored;
  const latest = check.latest;
  if (!latest || latest.version_code <= currentCode) return { level: 'none' };
  const required = check.min_version_code !== null && check.min_version_code > currentCode;
  const name = latest.version_name ? `${latest.version_name} (${latest.version_code})` : String(latest.version_code);
  const hint = platform === 'android' ? appUpdateText.androidHint : '';
  return {
    level: required ? 'required' : 'available',
    title: required ? appUpdateText.requiredTitle : appUpdateText.availableTitle(name),
    detail: [required ? appUpdateText.requiredDetail : latest.notes, required ? `Нова версія: ${name}.` : '', hint].filter(Boolean).join('\n'),
    action: platform === 'android' ? appUpdateText.androidAction : appUpdateText.iosAction,
    url: latest.url,
  };
}

/** Чи пора питати сервер знову. */
export function appUpdateDue(stored: StoredAppUpdate | null, currentCode: number, now: Date): boolean {
  if (!stored || stored.version_code !== currentCode) return true;
  return now.getTime() - Date.parse(stored.checked_at) >= APP_UPDATE_INTERVAL_MS;
}

/**
 * Версія з імені APK, яке дає збирання на GitHub Actions: `wms-sklad-<версія>-<номер збирання>[-test-key].apk`.
 * Номер збирання й є versionCode. Для інших імен — null (номер вводять вручну).
 */
export function parseApkName(fileName: string): { version_name: string; version_code: number } | null {
  const m = /^wms-sklad-(\d+(?:\.\d+)*)-(\d+)(?:-test-key)?\.apk$/i.exec(fileName.trim());
  if (!m) return null;
  return { version_name: m[1]!, version_code: Number(m[2]) };
}
