#!/bin/bash
# SQL на живому проєкті Supabase через Management API — лише з хмарної сесії Claude Code,
# де проксі сам додає токен (network secret середовища для api.supabase.com). Токен тут не зберігається.
# Використання: scripts/supabase-sql.sh <файл.sql | "SQL-рядок">
# Правила (CLAUDE.md): міграції — у транзакції з записом у supabase_migrations.schema_migrations,
# перевірки — у відкочених транзакціях (DO-блок, що закінчується raise exception 'ROLLBACK-OK …').
set -euo pipefail
REF=${SUPABASE_PROJECT_REF:-hjlottenbucaerfnhpby}
# Тіло запиту йде через stdin: великий SQL (імпорт тисяч рядків) не влазить в аргументи curl.
if [ -f "$1" ]; then
  python3 -c 'import json,sys; print(json.dumps({"query": open(sys.argv[1]).read()}))' "$1"
else
  python3 -c 'import json,sys; print(json.dumps({"query": sys.argv[1]}))' "$1"
fi | curl -sS -w '\nHTTP %{http_code}\n' -X POST "https://api.supabase.com/v1/projects/$REF/database/query" \
  -H 'Content-Type: application/json' --data-binary @-
