-- Епоха синхронізації: випадковий ідентифікатор бази. Відновлення з копії (scripts/restore-db.sh)
-- задає нову епоху. Лічильник sync_seq після відновлення відкочується до стану копії, тож курсори
-- телефонів стають недійсними: побачивши іншу епоху, телефон стирає локальну копію складу, забирає
-- все з нуля і повторно відправляє вже прийняті, але ще не прибрані з черги записи (сервер
-- ідемпотентний: що є в копії — «duplicate», чого немає — приймається знову).

create table public.sync_meta (
  singleton boolean primary key default true check (singleton),
  epoch     uuid not null default gen_random_uuid()
);
insert into public.sync_meta default values;
alter table public.sync_meta enable row level security;

create function public.sync_epoch() returns uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select epoch from sync_meta;
$$;
revoke all on function public.sync_epoch() from public, anon;
grant execute on function public.sync_epoch() to authenticated, service_role;
