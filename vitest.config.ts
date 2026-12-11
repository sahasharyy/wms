import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: {
    alias: {
      '@wms/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
      '@wms/local-db': fileURLToPath(new URL('./packages/local-db/src/index.ts', import.meta.url)),
      '@wms/labels': fileURLToPath(new URL('./packages/labels/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'tests/**/*.test.ts'],
    testTimeout: 60_000,
  },
});
