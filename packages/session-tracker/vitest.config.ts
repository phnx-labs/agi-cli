import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 60_000,
    hookTimeout: 30_000,
    include: ['tests/**/*.test.ts'],
    reporters: ['default'],
    pool: 'forks',
    // The live tests spawn real harness processes and read shared state: one file at a time, in one process
    // (vitest 4 dropped poolOptions.forks.singleFork; these are its replacement).
    fileParallelism: false,
    isolate: false,
  },
});
