import { defineConfig } from "vitest/config";
// Every test file boots its own embedded PGlite (WASM Postgres) and applies the
// schema. Running all files at once starves the machine and makes hook/test
// startup blow past the default timeouts, so cap the workers and allow room.
export default defineConfig({
  test: {
    maxWorkers: 3,
    setupFiles: ["./test/setup.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
