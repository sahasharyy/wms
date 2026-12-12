// Тести, яким потрібен локальний стенд tests/stack (Postgres + PostgREST): npm run test:stack.
import { defineConfig } from 'vitest/config';
import base from './vitest.config.ts';

export default defineConfig({
  ...base,
  test: { ...base.test, include: ['tests/stack/**/*.stack.ts'], fileParallelism: false },
});
