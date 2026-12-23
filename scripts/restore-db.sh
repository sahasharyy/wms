#!/usr/bin/env bash
# Відновлення копії з scripts/backup-db.sh у порожній проєкт Supabase (або тестову базу).
#
#   DATABASE_URL=postgres://…(цільова база) BACKUP_PASSPHRASE=… scripts/restore-db.sh <файл .tar.gpg|.tar>
#
# Цільова база має бути новою: у схемі public — нічого, схема auth — створена Supabase.
# Після відновлення скрипт друкує контрольні лічильники копії й відновленої бази: вони мають збігтися.
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL (цільова база) не задано}"
FILE="${1:?вкажіть файл копії}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

if [[ "$FILE" == *.gpg ]]; then
  : "${BACKUP_PASSPHRASE:?для .gpg потрібен BACKUP_PASSPHRASE}"
  gpg --batch --yes --pinentry-mode loopback --passphrase-fd 3 --decrypt --output "$WORK/backup.tar" "$FILE" 3<<<"$BACKUP_PASSPHRASE"
else
  cp "$FILE" "$WORK/backup.tar"
fi
tar -C "$WORK" -xf "$WORK/backup.tar"

# Спершу облікові записи: profiles посилаються на auth.users.
pg_restore --dbname="$DATABASE_URL" --no-owner --no-privileges --data-only --disable-triggers "$WORK/auth.dump" 2>&1 | grep -v 'disable-triggers' || true
# Схема public у новому проєкті вже є — її створення зі списку прибираємо.
pg_restore --list "$WORK/app.dump" | grep -Ev 'SCHEMA - public |COMMENT - SCHEMA public ' > "$WORK/app.list"
pg_restore --dbname="$DATABASE_URL" --no-owner --no-privileges --exit-on-error --use-list="$WORK/app.list" "$WORK/app.dump"

# Нова епоха синхронізації: телефони перезавантажать копію складу й повторно відправлять прийняте.
psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -c "
  do \$\$ begin
    if to_regclass('public.sync_meta') is not null then update public.sync_meta set epoch = gen_random_uuid(); end if;
  end \$\$;"

# Тригер профілю висить на auth.users, тож у копію public він не потрапляє (міграція 20261211000002).
psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -c "
  drop trigger if exists create_profile on auth.users;
  create trigger create_profile after insert on auth.users for each row execute function public.tg_create_profile();"

psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -c "
  create schema if not exists supabase_migrations;
  create table if not exists supabase_migrations.schema_migrations (version text primary key, statements text[], name text);"
pg_restore --dbname="$DATABASE_URL" --no-owner --no-privileges --data-only --exit-on-error "$WORK/migrations.dump"

psql "$DATABASE_URL" -X -q -A -t -c "
  select 'movements=' || count(*) from public.movements
  union all select 'documents=' || count(*) from public.documents
  union all select 'products=' || count(*) from public.products
  union all select 'stock_sum=' || coalesce(sum(qty), 0) from public.stock_balances
  union all select 'last_server_seq=' || coalesce(max(server_seq), 0) from public.movements" > "$WORK/restored.txt"
if diff -u "$WORK/counts.txt" "$WORK/restored.txt"; then
  echo "Відновлено, лічильники збігаються:"
  cat "$WORK/restored.txt"
else
  echo "Лічильники не збігаються" >&2
  exit 1
fi
