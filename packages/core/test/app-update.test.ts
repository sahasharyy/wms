import { describe, expect, test } from 'vitest';
import { appUpdateDue, appUpdateNotice, parseApkName, appUpdateText, type AppUpdateCheck, type StoredAppUpdate } from '@wms/core';

const check = (latest: number | null, min: number | null): AppUpdateCheck => ({
  latest: latest === null ? null : { version_code: latest, version_name: '0.2.0', url: 'https://x/wms.apk', notes: 'Пошук товару', created_at: '' },
  min_version_code: min,
  update_available: false,
  update_required: false,
});
const stored = (c: AppUpdateCheck, code = 5, at = '2026-12-13T10:00:00Z'): StoredAppUpdate => ({ check: c, version_code: code, checked_at: at });

describe('оновлення застосунку', () => {
  test('нова версія — пропозиція, обов’язкова — блок, своя або старша — нічого', () => {
    expect(appUpdateNotice(null, 5, 'android')).toEqual({ level: 'none' });
    expect(appUpdateNotice(stored(check(null, null)), 5, 'android')).toEqual({ level: 'none' });
    expect(appUpdateNotice(stored(check(5, 5)), 5, 'android')).toEqual({ level: 'none' });
    expect(appUpdateNotice(stored(check(6, null)), 5, 'android')).toMatchObject({
      level: 'available', title: appUpdateText.availableTitle('0.2.0 (6)'), action: appUpdateText.androidAction, url: 'https://x/wms.apk',
    });
    expect(appUpdateNotice(stored(check(7, 6)), 5, 'ios')).toMatchObject({ level: 'required', title: appUpdateText.requiredTitle, action: appUpdateText.iosAction });
    // Обов'язкова була 5 — поточна вже її має, тож лише пропозиція.
    expect(appUpdateNotice(stored(check(7, 5)), 5, 'android').level).toBe('available');
  });

  test('відповідь для старої версії не блокує щойно оновлений застосунок і вимагає нової перевірки', () => {
    const old = stored(check(7, 7), 5);
    expect(appUpdateNotice(old, 7, 'android')).toEqual({ level: 'none' });
    expect(appUpdateDue(old, 7, new Date('2026-12-13T10:01:00Z'))).toBe(true);
    expect(appUpdateDue(old, 5, new Date('2026-12-13T10:30:00Z'))).toBe(false);
    expect(appUpdateDue(old, 5, new Date('2026-12-13T11:00:00Z'))).toBe(true);
    expect(appUpdateDue(null, 5, new Date())).toBe(true);
  });

  test('версія з імені APK зі збирання', () => {
    expect(parseApkName('wms-sklad-0.1.0-42.apk')).toEqual({ version_name: '0.1.0', version_code: 42 });
    expect(parseApkName('wms-sklad-0.2.0-7-test-key.apk')).toEqual({ version_name: '0.2.0', version_code: 7 });
    expect(parseApkName('app-release.apk')).toBeNull();
  });
});
