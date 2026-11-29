// Worker builds alias "@electric-sql/pglite" here (wrangler.jsonc → alias). The embedded
// database is for tests and local dev only; on Workers bootFromEnv requires DATABASE_URL,
// so this keeps ~700 KB of dead code out of the production bundle.
export class PGlite {
  constructor() {
    throw new Error("PGlite is not bundled in the Worker. Set DATABASE_URL.");
  }
}
