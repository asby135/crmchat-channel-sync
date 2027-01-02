/**
 * Tests against a real Postgres. Locally:
 *
 *   pnpm db:test:up        # postgres:16 in Docker on port 5433
 *   TEST_DATABASE_URL=postgres://bot:bot@localhost:5433/bot_test <run tests>
 *
 * Without TEST_DATABASE_URL these tests are skipped, except in CI, where a
 * missing database fails the run instead of silently testing nothing.
 *
 * Each test gets its own schema, so test files can run in parallel.
 */
import { randomBytes } from "node:crypto";
import pg from "pg";

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

if (process.env.CI && !TEST_DATABASE_URL) {
  throw new Error("TEST_DATABASE_URL must be set in CI: database tests may not be skipped there");
}

// An `options` parameter in the URL overrides the search_path each test sets,
// and tests would then write to the shared schema.
if (TEST_DATABASE_URL && new URL(TEST_DATABASE_URL).searchParams.has("options")) {
  throw new Error("TEST_DATABASE_URL must not carry an `options` parameter: tests set their own search_path");
}

export const hasDatabase = Boolean(TEST_DATABASE_URL);

/** One statement on a short-lived connection, closed even if it fails. */
async function adminQuery(sql: string): Promise<void> {
  const admin = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1, connectionTimeoutMillis: 5_000 });
  try {
    await admin.query(sql);
  } finally {
    await admin.end();
  }
}

export interface TestSchema {
  /** A pool whose connections all use the test schema. */
  pool: pg.Pool;
  schema: string;
  /** A second, independent pool on the same schema (for concurrency tests). */
  newPool: () => pg.Pool;
  drop: () => Promise<void>;
}

export async function freshSchema(): Promise<TestSchema> {
  const schema = `test_${randomBytes(6).toString("hex")}`;
  await adminQuery(`CREATE SCHEMA ${schema}`);

  const pools: pg.Pool[] = [];
  const newPool = () => {
    const pool = new pg.Pool({
      connectionString: TEST_DATABASE_URL,
      options: `-c search_path=${schema}`,
      max: 4,
      connectionTimeoutMillis: 5_000,
    });
    pools.push(pool);
    return pool;
  };
  const pool = newPool();

  return {
    pool,
    schema,
    newPool,
    async drop() {
      await Promise.allSettled(pools.map((p) => p.end()));
      await adminQuery(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    },
  };
}
