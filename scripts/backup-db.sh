#!/usr/bin/env bash
# Резервна копія бази WMS: схема й дані public, історія міграцій (supabase_migrations) і облікові записи Auth.
#
#   DATABASE_URL=postgres://… BACKUP_PASSPHRASE=… scripts/backup-db.sh <каталог>
#
# Результат — <каталог>/wms-<дата>.tar.gpg (симетричне шифрування AES256).
# Без BACKUP_PASSPHRASE файл не шифрується (лише для локальних перевірок).
# Відновлення — docs/BACKUP.md.
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL не задано}"
OUT_DIR="${1:?вкажіть каталог для копії}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Схема й дані застосунку.
pg_dump "$DATABASE_URL" --format=custom --no-owner --no-privileges --schema=public --file="$WORK/app.dump"

# Історія міграцій — лише дані (таблицю в новому проєкті створює Supabase або restore-db.sh).
pg_dump "$DATABASE_URL" --format=custom --no-owner --no-privileges --data-only \
  --table=supabase_migrations.schema_migrations --file="$WORK/migrations.dump"

# Облікові записи Auth — лише дані: схему auth створює Supabase у новому проєкті.
pg_dump "$DATABASE_URL" --format=custom --no-owner --no-privileges --data-only \
  --table=auth.users --table=auth.identities --file="$WORK/auth.dump"

# Контрольні лічильники — щоб після відновлення звірити, що все на місці.
psql "$DATABASE_URL" -X -q -A -t -c "
  select 'movements=' || count(*) from public.movements
  union all select 'documents=' || count(*) from public.documents
  union all select 'products=' || count(*) from public.products
  union all select 'stock_sum=' || coalesce(sum(qty), 0) from public.stock_balances
  union all select 'last_server_seq=' || coalesce(max(server_seq), 0) from public.movements" > "$WORK/counts.txt"

mkdir -p "$OUT_DIR"
tar -C "$WORK" -cf "$WORK/wms-$STAMP.tar" app.dump auth.dump migrations.dump counts.txt
if [ -n "${BACKUP_PASSPHRASE:-}" ]; then
  gpg --batch --yes --pinentry-mode loopback --passphrase-fd 3 --symmetric --cipher-algo AES256 \
    --output "$OUT_DIR/wms-$STAMP.tar.gpg" "$WORK/wms-$STAMP.tar" 3<<<"$BACKUP_PASSPHRASE"
  echo "$OUT_DIR/wms-$STAMP.tar.gpg"
else
  mv "$WORK/wms-$STAMP.tar" "$OUT_DIR/"
  echo "$OUT_DIR/wms-$STAMP.tar"
fi
cat "$WORK/counts.txt"
