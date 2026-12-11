# WMS — облік товарів на складі

ТЗ: [docs/TZ-WMS.md](docs/TZ-WMS.md) (версія 1.1).

Поточний стан — етап 1 «Фундамент»: схема бази, журнал рухів, офлайн-синхронізація, спільне ядро, локальна база телефона (`packages/local-db`) і каркас мобільного застосунку (`apps/mobile`). Де стоїть робота і що далі — [docs/HANDOFF.md](docs/HANDOFF.md).

## Структура

```
docs/TZ-WMS.md                         ТЗ 1.1
supabase/migrations/…_init.sql         схема, тригери, RLS, push_batch / pull_changes
packages/core/src/                     спільне ядро TypeScript (телефон, адмінка, тести)
  labels.ts      мітки й вміст QR (B:/R:/P:/K: + 8 символів Crockford Base32)
  outbox.ts      черга рухів на телефоні, device_seq, стани pending / sent / rejected
  balances.ts    локальні залишки = знімок із сервера + черга
  replica.ts     локальна копія даних складу (у пам'яті; на телефоні буде SQLite)
  sync.ts        цикл синхронізації: push пакетами → pull від курсора → очищення черги
  scan.ts        правила сканування «комірка + товар»
  scan-flow.ts   кроки екрана сканування: приймання, переміщення, довідка
  documents.ts   виконання документа з журналу рухів
  i18n/uk.ts     українські тексти помилок і статусів
tests/db/                              тести схеми в PGlite і симуляція офлайн-телефонів
supabase/seed.sql                      тестовий склад K1
scripts/                               тестові користувачі, сторінка QR-міток
```

## Запуск

```powershell
npm install
```

```powershell
npm test
```

```powershell
npm run typecheck
```

Тести бази працюють у PGlite (Postgres у процесі Node), Docker не потрібен. Заглушка Supabase Auth — у `tests/db/harness.ts`.

`npm run e2e:web` — наскрізна перевірка застосунку в headless-браузері з фейковим Supabase на PGlite (потрібен Playwright із Chromium).

## Ключові рішення

- **Журнал рухів — джерело правди.** `movements` лише доповнюється (тригер забороняє UPDATE/DELETE). `stock_balances` ведеться тригером і звіряється з журналом функцією `stock_balance_mismatches()`.
- **Телефон пише лише через `push_batch`.** Ідемпотентно за UUID, кожен запис у власній підтранзакції. Помилки даних і прав потрапляють у `rejected_records` і на телефон, а тимчасові збої валять пакет, і телефон його повторить.
- **Курсор синхронізації без пропусків.** Один лічильник `sync_seq` під advisory-lock до кінця транзакції: номери видно в порядку фіксації.
- **Від'ємний залишок не відхиляється.** Сервер відкриває одну розбіжність `negative_balance` на пару «товар + комірка».
- **Інвентаризація без блокувань.** `inventory_diff()` рахує очікувану кількість на момент перерахунку комірки.

## Тестовий стенд

```powershell
$env:SUPABASE_URL="…"; $env:SUPABASE_SECRET_KEY="…"
npm run users:test   # kom1, kom2, zav, owner на складі K1 (після supabase/seed.sql)
npm run labels       # out/labels-K1.html — QR-мітки для друку
```

`npm run labels:local` будує ту саму сторінку на seed у PGlite (без мережі; мітки випадкові). Скрипти з `scripts/` запускаються як `.ts` напряму, тому потрібен Node 24.

## Далі за планом (етап 1)

Див. [docs/HANDOFF.md](docs/HANDOFF.md): живий проєкт Supabase, development build, гейт 1 на двох телефонах.
