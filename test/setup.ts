import { afterEach } from "vitest";
import { closeAllPglite } from "../src/db.js";

// Free each test's embedded Postgres (see closeAllPglite).
afterEach(async () => { await closeAllPglite(); });
