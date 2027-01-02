/**
 * `pnpm migrate`: apply new schema migrations to DATABASE_URL.
 * Railway runs it as the bot service's pre-deploy command; a non-zero exit
 * stops the deploy and the running version keeps serving.
 *
 * Never prints the connection string or the password. The runner itself sets
 * no statement timeout and its own lock limits, so the pool defaults do not
 * apply to migrations.
 */
import "dotenv/config";
import { createPool } from "./pool.js";
import { runMigrations } from "./migrate.js";
import { redactConnection } from "./redact.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("[migrate] DATABASE_URL is not set");
  process.exit(1);
}

const pool = createPool(url, { max: 1 });
try {
  const applied = await runMigrations(pool);
  console.log(applied.length ? `[migrate] Applied ${applied.length} migration(s)` : "[migrate] Up to date");
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[migrate] Failed: ${redactConnection(message, url)}`);
  process.exitCode = 1;
} finally {
  await pool.end().catch(() => {});
}
