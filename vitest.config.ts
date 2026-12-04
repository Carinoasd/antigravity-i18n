import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
    // 測試絕不可連網：全域 fetch 一律報錯，需要網路的功能必須注入假的 fetch
    setupFiles: ['tests/setup.ts'],
  },
});
