-- Зміна пароля після входу (запит власника 14.12.2026).
--
-- Пароль, який видав власник (створення облікового запису чи скидання в адмінці), — тимчасовий:
-- profiles.must_change_password = true, і адмінка та телефон після входу ведуть на зміну пароля.
-- Сам пароль змінює Supabase Auth (updateUser) з браузера чи телефона; після успіху клієнт
-- викликає password_changed(), що знімає позначку. Позначку ставить серверна функція admin-users
-- (ключем сервісу), користувач її не ставить і не бачить чужих.

alter table public.profiles add column must_change_password boolean not null default false;

create function public.password_changed() returns void
language sql security definer set search_path = public as $$
  update profiles set must_change_password = false where user_id = auth.uid() and must_change_password;
$$;
revoke all on function public.password_changed() from public, anon;
grant execute on function public.password_changed() to authenticated;
