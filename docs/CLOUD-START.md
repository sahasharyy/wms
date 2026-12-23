# Робота в хмарній сесії Claude Code

Хмарна сесія — це контейнер Linux, який Claude Code піднімає на claude.ai/code для репозиторію `sahasharyy/wms`. Тут проходять усі перевірки проєкту, зокрема `test:stack` і `e2e:admin`, які на Windows не стартують. Сюди ж застосовуються міграції на живий Supabase. Телефона, Expo Go, камери і вашої Wi-Fi-мережі хмара не бачить: для цього — [LOCAL-START.md](LOCAL-START.md).

## 1. Перед переходом (на ноутбуці)

Усе, що зроблено локально, має бути на GitHub: хмара клонує репозиторій заново і бачить лише запушене.

```powershell
git status
git push origin claude/relaxed-curie-p3j2z6
```

Файли `apps\mobile\.env` і `apps\admin\.env.local` у хмару не потрібні: тести піднімають власний стенд, а живу базу хмара бачить через Management API.

## 2. Середовище «wms»

Середовище вже створене (персональне, лише ваше); у ньому:

| Що | Значення |
| --- | --- |
| Мережа | обмежена: реєстри пакетів (npm, PyPI…), GitHub і `api.supabase.com` |
| Network secrets | `api.supabase.com` — PAT Supabase у заголовку `Authorization`; `hjlottenbucaerfnhpby.supabase.co` — секретний ключ у заголовку `apikey` |
| Скрипт підготовки | ставить Node 24, PostgREST 16.8 і залежності (`npm ci`), текст нижче |

Network secrets проксі сесії сам додає до запитів на ці хости. Claude їх не бачить, у коді й чаті вони не з'являються. Змінити чи відкликати: меню середовища в заголовку сесії → Edit → Network secrets. Після тестового етапу PAT і секретний ключ відкликати в Supabase, створити нові й зберегти тут же.

Скрипт підготовки (Edit → Setup script; виконується від root перед стартом кожної нової сесії, з папки, де лежить клон `wms`):

```bash
#!/bin/bash
set -euo pipefail
# Node 24 (проєкт потребує саме 24: node:sqlite, запуск .ts напряму).
if ! /opt/node24/bin/node -v 2>/dev/null | grep -q '^v24\.'; then
  mkdir -p /opt/node24
  curl -fsSL https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.xz | tar -xJ --strip-components=1 -C /opt/node24
fi
# PostgREST 16.8 для test:stack і e2e:admin (Postgres 16 уже є в образі).
if [ ! -x /usr/local/bin/postgrest ]; then
  curl -fsSL https://github.com/PostgREST/postgrest/releases/download/v16.8/postgrest-v16.8-linux-static-x86-64.tar.xz | tar -xJ -C /usr/local/bin
fi
# Залежності проєкту.
if [ -d wms ]; then (cd wms && PATH=/opt/node24/bin:$PATH npm ci --no-audit --no-fund); fi
```

Node 24 у контейнері не стоїть першим у `PATH` (за замовчуванням там Node 22), тому кожна команда в сесії починається з `export PATH=/opt/node24/bin:$PATH`. Chromium і Playwright для e2e уже є в образі.

## 3. Запуск сесії

claude.ai/code → новий сеанс → репозиторій `sahasharyy/wms`, середовище `wms`. Перше повідомлення:

> Продовжуємо WMS у хмарі. Прочитай CLAUDE.md, docs/HANDOFF.md і docs/CLOUD-START.md. Працюй у гілці claude/relaxed-curie-p3j2z6. Спершу перевір середовище: `export PATH=/opt/node24/bin:$PATH`, `node -v`, `npm test`, `npm run typecheck`, `npm run test:stack`. Далі — <завдання>.

## 4. Що в хмарі можна і як

| Дія | Команда |
| --- | --- |
| Юніт- і DB-тести, типи | `npm test`, `npm run typecheck`, `cd apps/mobile && npx tsc --noEmit`, `cd apps/admin && npx tsc --noEmit` |
| Стенд (Postgres + PostgREST + Auth-шлюз) | `npm run test:stack` |
| Адмінка в браузері проти стенду | `node tests/e2e/admin.e2e.ts [--skip-build] [--shots <dir>]` |
| Мобільний застосунок у вебрежимі проти PGlite | `node tests/e2e/web.e2e.ts [--skip-build] [--shots <dir>]` |
| SQL на живому проєкті | `scripts/supabase-sql.sh <файл.sql або "SQL">` |

Міграції на живий проєкт — за правилом з CLAUDE.md: `begin; <міграція>; insert into supabase_migrations.schema_migrations (version, name, statements) values (…); commit;`, потім перевірка у DO-блоці від імені користувача (`set_config('request.jwt.claims', …)`, `set local role authenticated`), що закінчується `raise exception 'ROLLBACK-OK …'` — так нічого не лишається в базі. Застосовано по 0014 включно.

Чого в хмарі немає: телефона і Expo Go, камери, звичайного браузера з вашим входом. Скриншоти e2e (`--shots`) — найближча заміна, щоб побачити екрани. Запити від імені власника до функції `admin-users` наживо з хмари не перевірити: проксі сесії підміняє авторизацію для хостів Supabase.

## 5. Повернення на ноутбук

Перед закриттям сесії все має бути закомічено й запушено в `claude/relaxed-curie-p3j2z6` — контейнер тимчасовий. На ноутбуці: `git pull`, `npm ci`, далі [LOCAL-START.md](LOCAL-START.md).
