# WMS — правила для Claude Code

Стан роботи й наступні кроки — `docs/HANDOFF.md`; ТЗ — `docs/TZ-WMS.md`; перехід на локальну машину — `docs/LOCAL-START.md`; хмарна сесія — `docs/CLOUD-START.md`; збирання APK і TestFlight — `docs/MOBILE-RELEASE.md`; адмінка на Cloudflare Pages — `docs/ADMIN-DEPLOY.md`; протокол гейту 1 — `docs/GATE-1.md`; бекапи — `docs/BACKUP.md`; НФВ і здача — `docs/NFR.md`.

## Git

Робоча гілка — `claude/relaxed-curie-p3j2z6`; пушити лише в неї. Pull request — лише на прохання власника. Перед пушем — `npm test` і `npm run typecheck`; CI (`.github/workflows/ci.yml`) додатково збирає Android-бандл і адмінку, проганяє `e2e:web`, `test:stack` і `e2e:admin`.

## Секрети

Секретний ключ Supabase (`sb_secret_…`), PAT, пароль бази й пароль тестових користувачів ніколи не потрапляють у код, коміти, `.env`-файли застосунків чи чат. У `apps/mobile/.env` і `apps/admin/.env.local` — лише URL і publishable key. Зміни на живому проєкті (`hjlottenbucaerfnhpby`): міграції — в транзакції з записом у `supabase_migrations.schema_migrations`, перевірки — у відкочених транзакціях, тестові дані не лишати.

## Код

Монорепо npm workspaces, Node 24 (у хмарній сесії — `export PATH=/opt/node24/bin:$PATH`, за замовчуванням там Node 22). `packages/core` — спільне ядро без платформних залежностей; `apps/mobile` — Expo SDK 58 (для API Expo звірятися з документацією SDK 58, див. `apps/mobile/AGENTS.md`); `apps/admin` — Next.js, статичний експорт, лише ключ користувача, права перевіряє RLS. Скрипти `.ts` запускаються напряму через type stripping: імпорти з розширенням `.ts`, без parameter properties і enum. Тексти інтерфейсу українською; ідентифікатори англійською.

Межі довіри: усі правила обліку — в базі (тригери, RPC, RLS), інтерфейс лише показує. Нова логіка бази — нова міграція плюс тест у `tests/db` (PGlite); логіка, що потребує Auth чи REST, — `tests/stack/*.stack.ts`.

## Windows

`npm run e2e:admin` і `npm run test:stack` працюють лише в Linux (CI або WSL). Системні папки (System32 тощо) не змінювати.
