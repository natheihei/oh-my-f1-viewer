import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'vendor/**/*.test.js'],
    environment: 'node',
  },
});
