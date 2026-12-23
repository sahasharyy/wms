-- Оновлення мобільного застосунку (13.12.2026).
--
-- Android ставиться APK-файлом, тож сам не оновлюється. Власник публікує в адмінці версію: номер збирання
-- (versionCode — номер запуску GitHub Actions), назву, примітки й посилання на APK у публічному кошику
-- Storage `app-releases` (для iOS — посилання на TestFlight). Версія з `required` робить усі старіші
-- застарілими: телефон не дає починати нові операції, доки не оновиться, але черга синхронізується далі.
-- Телефон питає `app_update_check` на старті й раз на годину; той самий виклик записує версію телефона
-- в `devices`, щоб завідувач бачив, хто не оновився.

create table public.app_releases (
  id           uuid primary key default gen_random_uuid(),
  platform     text not null check (platform in ('android', 'ios')),
  version_code int not null check (version_code > 0),
  version_name text not null default '',
  url          text not null check (url ~ '^https://'),
  notes        text not null default '',
  required     boolean not null default false,
  created_by   uuid default auth.uid() references public.profiles (user_id),
  created_at   timestamptz not null default now(),
  unique (platform, version_code)
);

alter table public.app_releases enable row level security;
create policy app_releases_read on public.app_releases for select to authenticated using (true);
create policy app_releases_insert on public.app_releases for insert to authenticated with check (public.is_owner());
create policy app_releases_update on public.app_releases for update to authenticated using (public.is_owner()) with check (public.is_owner());
create policy app_releases_delete on public.app_releases for delete to authenticated using (public.is_owner());
revoke all on public.app_releases from anon;
grant select, insert, update, delete on public.app_releases to authenticated;
grant select on public.app_releases to service_role;

alter table public.devices
  add column app_platform     text,
  add column app_version_code int,
  add column app_version_name text,
  add column app_checked_at   timestamptz;

-- Що є новішого для цього телефона. Повертає найновішу версію платформи, мінімальну дозволену
-- (найновішу з required) і чи треба оновлюватись.
create function public.app_update_check(p_device_id uuid, p_platform text, p_version_code int, p_version_name text default '')
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_latest public.app_releases;
  v_min    int;
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if not exists (select 1 from profiles where user_id = auth.uid() and is_active) then
    raise exception 'user_inactive' using errcode = '42501';
  end if;
  if p_platform not in ('android', 'ios') then
    raise exception 'bad_platform' using errcode = '22023';
  end if;
  if p_device_id is not null then
    insert into devices (id, app_platform, app_version_code, app_version_name, app_checked_at)
    values (p_device_id, p_platform, p_version_code, coalesce(p_version_name, ''), now())
    on conflict (id) do update set
      app_platform = excluded.app_platform, app_version_code = excluded.app_version_code,
      app_version_name = excluded.app_version_name, app_checked_at = excluded.app_checked_at;
  end if;
  select * into v_latest from app_releases where platform = p_platform order by version_code desc limit 1;
  select max(version_code) into v_min from app_releases where platform = p_platform and required;
  return jsonb_build_object(
    'latest', case when v_latest.id is null then null else jsonb_build_object(
      'version_code', v_latest.version_code, 'version_name', v_latest.version_name,
      'url', v_latest.url, 'notes', v_latest.notes, 'created_at', v_latest.created_at) end,
    'min_version_code', v_min,
    'update_available', coalesce(v_latest.version_code > p_version_code, false),
    'update_required', coalesce(v_min > p_version_code, false));
end $$;
revoke all on function public.app_update_check(uuid, text, int, text) from public, anon;
grant execute on function public.app_update_check(uuid, text, int, text) to authenticated;

-- Кошик для APK: читати може будь-хто за посиланням (браузер телефона качає файл без сесії; у APK лише
-- адреса проєкту й publishable key, дані закриває RLS), писати — лише власник. Схеми storage немає в тестовій
-- базі PGlite, тому блок умовний.
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'storage') then
    insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    values ('app-releases', 'app-releases', true, 52428800,
            array['application/vnd.android.package-archive', 'application/octet-stream'])
    on conflict (id) do nothing;
    execute $p$create policy app_releases_owner_select on storage.objects for select to authenticated
      using (bucket_id = 'app-releases' and public.is_owner())$p$;
    execute $p$create policy app_releases_owner_insert on storage.objects for insert to authenticated
      with check (bucket_id = 'app-releases' and public.is_owner())$p$;
    execute $p$create policy app_releases_owner_update on storage.objects for update to authenticated
      using (bucket_id = 'app-releases' and public.is_owner()) with check (bucket_id = 'app-releases' and public.is_owner())$p$;
    execute $p$create policy app_releases_owner_delete on storage.objects for delete to authenticated
      using (bucket_id = 'app-releases' and public.is_owner())$p$;
  end if;
end $$;
