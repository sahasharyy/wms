-- Права для service_role (secret key: скрипти розробника, майбутня адмінка на сервері).
-- Нові проєкти Supabase не видають ролям Data API прав на нові таблиці й функції автоматично,
-- тому їх треба надати явно. service_role оминає RLS, але не тригери: журнал рухів
-- лишається append-only, мітки й коефіцієнти упаковок — незмінними.

grant usage on schema public to service_role;
grant select, insert, update, delete on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;
