# Адмінка на Cloudflare Pages

Адмінка — статичний сайт (Next.js, `output: 'export'`), тож розміщується на Cloudflare Pages без сервера. Дані й права — у Supabase (RLS); у збирання потрапляють лише адреса проєкту й publishable key з `apps/admin/.env.example`.

## Що вже є

Проєкт Pages `wms-admin` в акаунті Cloudflare власника (створено 14.12.2026). Робоча адреса — https://wms-admin-842.pages.dev (гілка `main`). Кожна інша гілка викладається як попередній перегляд на `https://<гілка-через-дефіси>.wms-admin-842.pages.dev`, наприклад `claude-relaxed-curie-p3j2z6.wms-admin-842.pages.dev`.

Викладає workflow `.github/workflows/admin-deploy.yml`: на кожен пуш у `main` чи `claude/**`, що змінює адмінку, ядро, етикетки або lock-файл, а також вручну (Actions → «Адмінка на Cloudflare Pages» → Run workflow). Збирання ~2 хвилини; відкриті вкладки адмінки підхоплюють нову версію після перезавантаження сторінки.

## Що потрібно зробити один раз

У репозиторії GitHub: Settings → Secrets and variables → Actions → New repository secret, ім'я `CLOUDFLARE_API_TOKEN`, значення — API-токен Cloudflare з дозволом Account → Cloudflare Pages → Edit (той самий, що створено для хмарної сесії, або окремий). Без секрету workflow збирає адмінку, але не викладає і лишає попередження.

Після першого викладання варто обмежити серверну функцію користувачів своїм доменом: `supabase secrets set ALLOWED_ORIGINS=https://wms-admin-842.pages.dev` (через панель Supabase: Edge Functions → Secrets). Зараз вона приймає запити з будь-якого сайту — безпечно, бо кожен виклик перевіряє токен власника, але зайве.

## Чому не викладаємо з хмарної сесії Claude

Wrangler вантажить файли з тимчасовим ключем у заголовку Authorization, а проксі хмарної сесії підставляє туди збережений API-токен — Cloudflare відповідає «Authorization failed». Створити проєкт і читати акаунт із сесії можна, викладати — через GitHub Actions.

Wrangler 4 за замовчуванням перенаправляє `pages` на Workers; проєкт `wms-admin` створено як класичний Pages (`--force` лише при створенні), тож `pages deploy` працює з токеном, у якого є лише дозвіл на Pages.

## Власний домен

Pages → wms-admin → Custom domains → Set up a domain. Якщо домен у Cloudflare, запис додасться сам; інакше — CNAME на `wms-admin-842.pages.dev`. Після цього додати домен і в `ALLOWED_ORIGINS`.
