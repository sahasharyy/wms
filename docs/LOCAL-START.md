# Перехід з хмарної сесії на локальну (Windows)

Хмарна сесія не дістає до ноутбука, тож роботу, якій потрібен ваш комп'ютер, телефон у вашій мережі чи звичайний браузер, веде Claude Code, запущений на самому ноутбуці. Увесь код, історія й документація вже на GitHub, у гілці `claude/relaxed-curie-p3j2z6`; у хмарі нічого незбереженого не лишилось.

## 1. Встановити інструменти

Git для Windows: https://git-scm.com/download/win (налаштування за замовчуванням підходять).

Node.js 24: https://nodejs.org/en/download — вибрати саме v24. Проєкт потребує щонайменше 24 (вбудований `node:sqlite`, запуск `.ts` напряму); з новішою версією він не перевірявся. Перевірка в PowerShell: `node -v` має показати `v24.…`.

Застосунок Claude (Claude Desktop) з Claude Code: https://claude.ai/download — оновити до останньої версії, якщо вже стоїть.

Expo Go на телефон з Google Play або App Store (для перевірки мобільного застосунку).

## 2. Забрати проєкт

Не в System32 і не в синхронізовані хмарою папки (WPS Cloud Files, OneDrive): `node_modules` — це десятки тисяч файлів. Звичайна папка в профілі:

```powershell
mkdir $HOME\Projects
cd $HOME\Projects
git clone https://github.com/sahasharyy/wms.git
cd wms
git checkout claude/relaxed-curie-p3j2z6
npm ci
```

Репозиторій приватний: якщо git попросить вхід, відкриється вікно GitHub у браузері.

## 3. Ключі (лише публічні)

У двох файлах потрібен URL проєкту й publishable key — той, що починається з `sb_publishable_`, ви його вже давали; знайти можна в Supabase: Project Settings → API Keys. Секретний ключ (`sb_secret_…`) у ці файли не вписувати ніколи.

```powershell
copy apps\mobile\.env.example apps\mobile\.env
copy apps\admin\.env.example apps\admin\.env.local
notepad apps\mobile\.env
notepad apps\admin\.env.local
```

URL: `https://hjlottenbucaerfnhpby.supabase.co`. Обидва файли git ігнорує.

## 4. Запустити Claude Code у папці проєкту

У Claude Desktop відкрити вкладку Code і вибрати папку `…\Projects\wms` (або в терміналі в цій папці: `claude`). У корені лежить `CLAUDE.md` з правилами проєкту, Claude прочитає його сам.

Першим повідомленням можна вставити:

> Продовжуємо WMS локально на Windows. Прочитай CLAUDE.md, docs/HANDOFF.md і docs/LOCAL-START.md. Спершу перевір середовище: `node -v`, `npm test`, `npm run typecheck`. Потім по черзі: (1) адмінка проти живого Supabase (`npm run admin:dev`) — вхід власником, сторінка «Користувачі»: чи завантажується список з функції admin-users; (2) мобільний застосунок у Expo Go — сценарій з пункту 4 HANDOFF; (3) підготовка до гейту 1 за docs/GATE-1.md. Паролі я вводитиму сам.

## 5. Що саме перевірити першим (те, чого не можна було з хмари)

Функція `admin-users` наживо від імені власника. Хмарний проксі підміняв заголовок авторизації, тож справжній токен до неї не доходив. `npm run admin:dev` → http://localhost:3100 → вхід `owner@wms.test` → «Користувачі». Якщо замість попередження про недоступну функцію з'явились колонки «Email» і «Останній вхід» — працює. Якщо ні, текст помилки — головна підказка (найімовірніше, ключ у оточенні функції).

Мобільний застосунок у Expo Go: `cd apps\mobile` → `npx expo start` → QR з телефона (телефон і ноутбук в одній мережі Wi-Fi). Вхід `kom1@wms.test`, приймання в RCV → переміщення в A-01-1-1 → довідка; потім режим польоту й досинхронізація черги. Якщо Expo Go відмовиться через нативні модулі — потрібна development build (HANDOFF, пункт 5).

Гейт 1 — за протоколом `docs/GATE-1.md` на двох телефонах.

## Що не працює на Windows

`npm run e2e:admin` і `npm run test:stack` піднімають Postgres і PostgREST у Linux-стилі (`/usr/lib/postgresql`, `runuser`) — на Windows вони не стартують. Їх проганяє CI на кожен пуш; локально — лише через WSL. Звичайні `npm test` і `npm run typecheck` від Linux не залежать, але на Windows ще не запускались: якщо щось впаде через шляхи чи кінці рядків, це перше, що варто виправити.

## Безпека

Пароль тестових користувачів — лише у вас, у репозиторій і в чат його не вставляти. Секретний ключ Supabase після тестового етапу відкликати й створити новий (Project Settings → API Keys); функція `admin-users` отримує ключ від платформи сама, тож заміна ключа її не зламає.
