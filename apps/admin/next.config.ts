import type { NextConfig } from 'next';

// Статичний експорт: адмінка — набір сторінок, які ходять у Supabase напряму з токеном користувача.
// Права перевіряє RLS у базі, тож серверної частини з секретами немає, а зібране можна покласти
// на будь-який статичний хостинг.
const config: NextConfig = {
  output: 'export',
  trailingSlash: true,
  images: { unoptimized: true },
  transpilePackages: ['@wms/core', '@wms/labels'],
  reactStrictMode: true,
};

export default config;
