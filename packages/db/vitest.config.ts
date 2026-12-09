import { defineConfig } from 'vitest/config'

// @kanbini/db tests run against an in-memory better-sqlite3 + the
// real Drizzle migrations on disk - same driver production uses, so
// schema changes / migration bugs surface here rather than after a
// release. better-sqlite3 13+ is a Node-API addon, so the one prebuilt
// binary loads under the test runner's Node and under Electron alike.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Each test file opens its own :memory: DB; running them in
    // parallel inside the same process is safe but slow on Windows
    // due to better-sqlite3 init cost. `pool: 'threads'` (default)
    // is fine.
    testTimeout: 10_000
  }
})
