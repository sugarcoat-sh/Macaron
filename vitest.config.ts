import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['packages/{core,cli}/test/unit/**/*.test.ts'] } },
      {
        plugins: [vue()],
        test: {
          name: 'desktop',
          include: ['packages/desktop/test/**/*.test.ts'],
          environment: 'happy-dom',
          testTimeout: 30_000,
        },
      },
      {
        test: {
          name: 'integration',
          include: ['packages/{core,cli}/test/integration/**/*.test.ts'],
          testTimeout: 30_000,
        },
      },
    ],
  },
});
