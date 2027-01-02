/**
 * Schema migrations: plain .sql files in `migrations/`, applied in name order.
 *
 *   read + check files --> advisory lock (wait up to 5 min) --> check history
 *     --> each new file in its own transaction, lock_timeout 5 s, retried
 *     --> unlock, throw the connection away
 *
 * - Two processes starting at once (a deploy runs old and new side by side)
 *   wait on one advisory lock, so each migration runs once.
 * - No statement timeout: a migration may legitimately run long. lock_timeout
 *   keeps a DDL from queueing behind the running bot, which would make every
 *   bot query on that table wait behind the DDL. A lock conflict is retried.
 * - A failing file is rolled back completely and stops the run; the files
 *   before it stay applied.
 * - History is append-only. An applied file that was edited, renamed or
 *   deleted, or a new file that sorts before an applied one, stops the run:
 *   fix forward with a new file.
 * - Files may not control the transaction (BEGIN, COMMIT, ...) or use
 *   CONCURRENTLY, which cannot run inside one.
 * - Needs a direct connection: session advisory locks do not work through a
 *   transaction-mode pooler (PgBouncer).
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { checkout, inTransaction } from "./pool.js";
import { sleep } from "../lib/rate-limiter.js";

/** Any fixed number; only this runner takes it. */
const DEFAULT_LOCK_KEY = 726_150_001;

/** `migrations/` at the project root, from both `src/db` and `dist/db`. */
export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));

export interface MigrateOptions {
  /** Advisory lock key; tests use their own so they do not wait on each other. */
  lockKey?: number;
  /** How long to wait for another runner to finish. Default 5 minutes. */
  lockWaitMs?: number;
  /** Postgres lock_timeout for each migration. Default 5s. */
  lockTimeout?: string;
  /** Attempts per file when a table lock is not available. Default 3. */
  lockRetries?: number;
  /** Pause before the next attempt, doubled each time. Default 2 s. */
  retryDelayMs?: number;
}

export class MigrationChangedError extends Error {
  constructor(public readonly migration: string) {
    super(`Migration ${migration} was edited after it was applied. Add a new migration instead.`);
    this.name = "MigrationChangedError";
  }
}

export class MigrationHistoryError extends Error {
  constructor(message: string) {
    super(`${message} Migrations are append-only: fix forward with a new file.`);
    this.name = "MigrationHistoryError";
  }
}

export class MigrationsDirMissingError extends Error {
  constructor(dir: string) {
    super(`Migrations folder not found at ${dir}. Is it part of the deployed build?`);
    this.name = "MigrationsDirMissingError";
  }
}

export class UnsupportedMigrationError extends Error {
  constructor(migration: string, reason: string) {
    super(`Migration ${migration} ${reason}`);
    this.name = "UnsupportedMigrationError";
  }
}

export class MigrationLockTimeoutError extends Error {
  constructor(seconds: number) {
    super(`Another migration is still running after ${seconds}s. Try the deploy again once it has finished.`);
    this.name = "MigrationLockTimeoutError";
  }
}

interface Migration {
  name: string;
  sql: string;
  checksum: string;
}

const checksum = (sql: string) => createHash("sha256").update(sql).digest("hex");

/** SQL with comments and dollar-quoted bodies (function code) blanked out. */
function statementText(sql: string): string {
  return sql
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?\$\1\$/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/'(?:[^']|'')*'/g, "''");
}

function checkSupported(m: Migration): void {
  const text = statementText(m.sql);
  if (/(^|;)\s*(BEGIN|COMMIT|ROLLBACK|END|START\s+TRANSACTION|SAVEPOINT|RELEASE)\b/i.test(text)) {
    throw new UnsupportedMigrationError(m.name, "controls the transaction itself; the runner wraps every file in one.");
  }
  if (/\bCONCURRENTLY\b/i.test(text)) {
    throw new UnsupportedMigrationError(m.name, "uses CONCURRENTLY, which cannot run inside the runner's transaction.");
  }
}

async function readMigrations(dir: string): Promise<Migration[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new MigrationsDirMissingError(dir);
    throw err;
  }
  const files = names.filter((n) => n.endsWith(".sql")).sort();
  const migrations = await Promise.all(
    files.map(async (name) => {
      const sql = await readFile(join(dir, name), "utf8");
      return { name, sql, checksum: checksum(sql) };
    }),
  );
  migrations.forEach(checkSupported);
  return migrations;
}

function checkHistory(migrations: Migration[], applied: Map<string, string>): Migration[] {
  const onDisk = new Map(migrations.map((m) => [m.name, m]));
  for (const [name, sum] of applied) {
    const file = onDisk.get(name);
    if (!file) throw new MigrationHistoryError(`Applied migration ${name} is no longer in the migrations folder.`);
    if (file.checksum !== sum) throw new MigrationChangedError(name);
  }
  const lastApplied = [...applied.keys()].sort().at(-1);
  const pending = migrations.filter((m) => !applied.has(m.name));
  const early = lastApplied && pending.find((m) => m.name < lastApplied);
  if (early) {
    throw new MigrationHistoryError(`New migration ${early.name} sorts before ${lastApplied}, which is already applied.`);
  }
  return pending;
}

async function acquireLock(client: pg.PoolClient, key: number, waitMs: number): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const { rows } = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [key]);
    if (rows[0].ok) return;
    if (Date.now() >= deadline) throw new MigrationLockTimeoutError(Math.round(waitMs / 1000));
    await sleep(Math.min(1_000, Math.max(50, deadline - Date.now())));
  }
}

const isLockTimeout = (err: unknown) => (err as { code?: string }).code === "55P03";

/** Apply new migrations; returns the names applied by this call. */
export async function runMigrations(
  pool: pg.Pool,
  dir = DEFAULT_MIGRATIONS_DIR,
  options: MigrateOptions = {},
): Promise<string[]> {
  const {
    lockKey = DEFAULT_LOCK_KEY,
    lockWaitMs = 5 * 60_000,
    lockTimeout = "5s",
    lockRetries = 3,
    retryDelayMs = 2_000,
  } = options;
  if (!/^\d+(ms|s)$/.test(lockTimeout)) throw new Error(`lockTimeout must look like 5s or 500ms, got ${lockTimeout}`);

  const migrations = await readMigrations(dir);
  const { client, release } = await checkout(pool);
  let locked = false;
  try {
    // Session settings for this connection only; it is discarded at the end.
    await client.query("SET statement_timeout = 0");
    await client.query("SET idle_in_transaction_session_timeout = '60s'");
    await acquireLock(client, lockKey, lockWaitMs);
    locked = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query<{ name: string; checksum: string }>(
      "SELECT name, checksum FROM schema_migrations",
    );
    const pending = checkHistory(migrations, new Map(rows.map((r) => [r.name, r.checksum])));

    const done: string[] = [];
    for (const m of pending) {
      for (let attempt = 1; ; attempt++) {
        const outcome = await inTransaction(client, async (tx) => {
          await tx.query(`SET LOCAL lock_timeout = '${lockTimeout}'`);
          await tx.query(m.sql);
          await tx.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [m.name, m.checksum]);
        });
        if ("result" in outcome) break;
        if (outcome.broken) throw outcome.error;
        if (isLockTimeout(outcome.error) && attempt < lockRetries) {
          console.warn(`[migrate] ${m.name} is waiting for a table lock, attempt ${attempt} of ${lockRetries}`);
          await sleep(retryDelayMs * 2 ** (attempt - 1));
          continue;
        }
        const reason = isLockTimeout(outcome.error)
          ? `could not get a table lock within ${lockTimeout}, ${lockRetries} times; the running app holds it`
          : (outcome.error as Error).message;
        throw new Error(`Migration ${m.name} failed: ${reason}`, { cause: outcome.error });
      }
      console.log(`[migrate] Applied ${m.name}`);
      done.push(m.name);
    }
    return done;
  } finally {
    if (locked) await client.query("SELECT pg_advisory_unlock($1)", [lockKey]).catch(() => {});
    // Always discard the connection: it carries session settings, and closing
    // it frees the advisory lock even if the unlock above failed.
    release(new Error("migration connection is not reused"));
  }
}
