-- Профіль створюється разом із користувачем Supabase Auth.
-- Ім'я береться з user_metadata.full_name (admin.createUser({ user_metadata: { full_name } })).
-- Роль на складі тут не призначається: це робить керівник через user_warehouses.

create function public.tg_create_profile() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into public.profiles (user_id, full_name)
  values (new.id, coalesce(nullif(trim(new.raw_user_meta_data ->> 'full_name'), ''), ''))
  on conflict (user_id) do nothing;
  return null;
end $$;

revoke all on function public.tg_create_profile() from public, anon, authenticated;

create trigger create_profile after insert on auth.users
  for each row execute function public.tg_create_profile();

-- Користувачі, створені до цієї міграції.
insert into public.profiles (user_id, full_name)
select u.id, coalesce(nullif(trim(u.raw_user_meta_data ->> 'full_name'), ''), '')
from auth.users u
on conflict (user_id) do nothing;
