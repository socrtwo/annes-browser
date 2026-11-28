import { defineConfig } from 'vitest/config';

// Tests live in tests/. Agent worktrees under .claude/ hold whole copies of the repository; never collect them.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['**/node_modules/**', '.claude/**'],
  },
});
