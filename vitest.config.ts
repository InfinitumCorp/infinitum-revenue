import { defineConfig } from "vitest/config";

// PGlite compiles Postgres to WASM per test file. With the files running in
// parallel the first hook in a worker can take well over the 5s/10s defaults,
// so give startup and the embedded database room before calling it a failure.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
