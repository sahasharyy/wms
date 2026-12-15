// Версії мобільного застосунку: публікує власник, телефони дізнаються через RPC app_update_check.
import { supabase } from './supabase';

export type AppPlatform = 'android' | 'ios';

export interface AppRelease {
  id: string;
  platform: AppPlatform;
  version_code: number;
  version_name: string;
  url: string;
  notes: string;
  required: boolean;
  created_at: string;
}

export const RELEASES_BUCKET = 'app-releases';

export async function loadReleases(): Promise<AppRelease[]> {
  const { data, error } = await supabase
    .from('app_releases')
    .select('id, platform, version_code, version_name, url, notes, required, created_at')
    .order('platform')
    .order('version_code', { ascending: false });
  if (error) throw error;
  return (data ?? []) as AppRelease[];
}

/** Кладе APK у публічний кошик і повертає постійне посилання для завантаження. */
export async function uploadApk(file: File, versionCode: number): Promise<string> {
  const path = `android/wms-sklad-${versionCode}-${Date.now()}.apk`;
  const { error } = await supabase.storage
    .from(RELEASES_BUCKET)
    .upload(path, file, { contentType: 'application/vnd.android.package-archive', upsert: false });
  if (error) throw error;
  return supabase.storage.from(RELEASES_BUCKET).getPublicUrl(path).data.publicUrl;
}

export async function publishRelease(r: Omit<AppRelease, 'id' | 'created_at'>): Promise<void> {
  const { error } = await supabase.from('app_releases').insert(r);
  if (error) throw error;
}

export async function setReleaseRequired(id: string, required: boolean): Promise<void> {
  const { error } = await supabase.from('app_releases').update({ required }).eq('id', id);
  if (error) throw error;
}

export async function deleteRelease(id: string): Promise<void> {
  const { error } = await supabase.from('app_releases').delete().eq('id', id);
  if (error) throw error;
}
