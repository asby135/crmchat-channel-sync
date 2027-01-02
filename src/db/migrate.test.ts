import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, writeFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import {
  runMigrations,
  MigrationChangedError,
  MigrationHistoryError,
  MigrationLockTimeoutError,
  MigrationsDirMissingError,
  UnsupportedMigrationError,
  type MigrateOptions,
} from "./migrate.js";
import { freshSchema, hasDatabase, TEST_DATABASE_URL, type TestSchema } from "../test-support/db.js";

// Migrations are plain .sql files applied in name order, each in its own
// transaction, under an advisory lock so two starting processes never race.
describe.runIf(hasDatabase)("runMigrations", () => {
  let db: TestSchema;
  let dir: string;
  // Each test has its own advisory lock key, so test files running in
  // parallel do not wait on each other.
  let opts: MigrateOptions;
  const run = (pool: pg.Pool = db.pool, extra: Partial<MigrateOptions> = {}) =>
    runMigrations(pool, dir, { ...opts, ...extra });

  const file = (name: string, sql: string) => writeFile(join(dir, name), sql);
  const tables = async () =>
    (
      await db.pool.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY 1",
        [db.schema],
      )
    ).rows.map((r) => r.table_name);

  beforeEach(async () => {
    db = await freshSchema();
    dir = await mkdtemp(join(tmpdir(), "migrations-"));
    opts = { lockKey: Math.floor(Math.random() * 1e9), retryDelayMs: 50 };
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.drop();
    await rm(dir, { recursive: true, force: true });
  });

  it("applies every .sql file in name order and records it", async () => {
    await file("0002_b.sql", "CREATE TABLE b (id int REFERENCES a(id));");
    await file("0001_a.sql", "CREATE TABLE a (id int PRIMARY KEY);");
    await file("README.md", "not a migration");

    const applied = await run();

    expect(applied).toEqual(["0001_a.sql", "0002_b.sql"]);
    expect(await tables()).toEqual(["a", "b", "schema_migrations"]);
  });

  it("applies nothing the second time", async () => {
    await file("0001_a.sql", "CREATE TABLE a (id int);");
    await run();

    expect(await run()).toEqual([]);
  });

  it("applies only the new file after a deploy adds one", async () => {
    await file("0001_a.sql", "CREATE TABLE a (id int);");
    await run();
    await file("0002_b.sql", "CREATE TABLE b (id int);");

    expect(await run()).toEqual(["0002_b.sql"]);
  });

  it("works with an empty migrations folder", async () => {
    expect(await run()).toEqual([]);
    expect(await tables()).toEqual(["schema_migrations"]);
  });

  // If a build ever leaves migrations/ out, "Up to date" would let new code
  // start on an old schema.
  it("fails when the migrations folder is missing", async () => {
    await expect(runMigrations(db.pool, join(dir, "missing"), opts)).rejects.toBeInstanceOf(
      MigrationsDirMissingError,
    );
  });

  it("refuses a file that controls the transaction itself", async () => {
    await file("0001_a.sql", "CREATE TABLE a (id int);\nCOMMIT;\nCREATE TABLE b (id int);");

    await expect(run()).rejects.toBeInstanceOf(UnsupportedMigrationError);
    // Refused before anything in the database is touched.
    expect(await tables()).toEqual([]);
  });

  it("refuses CONCURRENTLY, which cannot run inside the runner's transaction", async () => {
    await file("0001_a.sql", "CREATE TABLE a (id int);");
    await file("0002_idx.sql", "CREATE INDEX CONCURRENTLY a_id ON a (id);");

    await expect(run()).rejects.toBeInstanceOf(UnsupportedMigrationError);
    // Refused before anything in the database is touched.
    expect(await tables()).toEqual([]);
  });

  it("allows BEGIN and END inside a function body", async () => {
    await file(
      "0001_fn.sql",
      "CREATE FUNCTION touch() RETURNS trigger AS $$\nBEGIN\n  NEW.x := 1;\n  RETURN NEW;\nEND;\n$$ LANGUAGE plpgsql;",
    );

    expect(await run()).toEqual(["0001_fn.sql"]);
  });

  it("refuses to run when an applied migration is gone from disk", async () => {
    await file("0001_a.sql", "CREATE TABLE a (id int);");
    await run();
    await unlink(join(dir, "0001_a.sql"));
    await file("0002_b.sql", "CREATE TABLE b (id int);");

    await expect(run()).rejects.toBeInstanceOf(MigrationHistoryError);
    expect(await tables()).not.toContain("b");
  });

  it("refuses a renamed migration instead of running it a second time", async () => {
    await file("0001_a.sql", "CREATE TABLE a (id int);");
    await run();
    await unlink(join(dir, "0001_a.sql"));
    await file("0001_create_a.sql", "CREATE TABLE a (id int);");

    await expect(run()).rejects.toBeInstanceOf(MigrationHistoryError);
  });

  it("refuses a new file that sorts before one already applied", async () => {
    await file("0002_b.sql", "CREATE TABLE b (id int);");
    await run();
    await file("0001_a.sql", "CREATE TABLE a (id int);");

    await expect(run()).rejects.toBeInstanceOf(MigrationHistoryError);
    expect(await tables()).not.toContain("a");
  });

  it("runs without a statement timeout even on a pool that has one", async () => {
    await file(
      "0001_check.sql",
      "DO $$ BEGIN IF current_setting('statement_timeout') <> '0' THEN RAISE EXCEPTION 'timeout is %', current_setting('statement_timeout'); END IF; END $$;",
    );
    const pool = new pg.Pool({
      connectionString: TEST_DATABASE_URL,
      options: `-c search_path=${db.schema} -c statement_timeout=100`,
      max: 1,
    });
    try {
      expect(await run(pool)).toEqual(["0001_check.sql"]);
    } finally {
      await pool.end();
    }
  });

  it("gives up with a clear error while another migration holds the lock", async () => {
    const other = await db.pool.connect();
    await other.query("SELECT pg_advisory_lock($1)", [opts.lockKey]);
    try {
      await expect(run(db.newPool(), { lockWaitMs: 300 })).rejects.toBeInstanceOf(MigrationLockTimeoutError);
    } finally {
      await other.query("SELECT pg_advisory_unlock($1)", [opts.lockKey]);
      other.release();
    }
  });

  // An ALTER waiting behind the running bot would make every bot query on
  // that table wait behind the ALTER. lock_timeout makes it give up instead.
  it("does not queue behind a table lock held by the running app", async () => {
    await file("0001_a.sql", "CREATE TABLE a (id int);");
    await run();
    await file("0002_alter.sql", "ALTER TABLE a ADD COLUMN x int;");
    const app = await db.pool.connect();
    await app.query("BEGIN; LOCK TABLE a IN ACCESS SHARE MODE;");
    try {
      const started = Date.now();
      await expect(run(db.newPool(), { lockTimeout: "100ms", lockRetries: 1 })).rejects.toThrow(/0002_alter\.sql/);
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      await app.query("ROLLBACK");
      app.release();
    }
    expect(await run()).toEqual(["0002_alter.sql"]);
  });

  it("retries a table lock that frees up shortly", async () => {
    await file("0001_a.sql", "CREATE TABLE a (id int);");
    await run();
    await file("0002_alter.sql", "ALTER TABLE a ADD COLUMN x int;");
    const app = await db.pool.connect();
    await app.query("BEGIN; LOCK TABLE a IN ACCESS SHARE MODE;");
    setTimeout(() => {
      app.query("ROLLBACK").finally(() => app.release());
    }, 250);

    expect(await run(db.newPool(), { lockTimeout: "100ms", lockRetries: 5, retryDelayMs: 100 })).toEqual([
      "0002_alter.sql",
    ]);
  });

  it("frees the lock after a failed migration, so the next deploy can run", async () => {
    await file("0001_bad.sql", "SELECT * FROM no_such_table;");
    await expect(run()).rejects.toThrow();
    await file("0001_bad.sql", "CREATE TABLE a (id int);");

    expect(await run(db.newPool(), { lockWaitMs: 1_000 })).toEqual(["0001_bad.sql"]);
  });

  it("rolls back a failing migration completely and keeps the ones before it", async () => {
    await file("0001_a.sql", "CREATE TABLE a (id int);");
    await file("0002_bad.sql", "CREATE TABLE b (id int); SELECT * FROM no_such_table;");
    await file("0003_c.sql", "CREATE TABLE c (id int);");

    await expect(run()).rejects.toThrow(/0002_bad\.sql/);

    expect(await tables()).toEqual(["a", "schema_migrations"]);
    const recorded = await db.pool.query("SELECT name FROM schema_migrations ORDER BY name");
    expect(recorded.rows.map((r) => r.name)).toEqual(["0001_a.sql"]);
  });

  it("refuses to run when an applied migration was edited", async () => {
    await file("0001_a.sql", "CREATE TABLE a (id int);");
    await run();
    await file("0001_a.sql", "CREATE TABLE a (id bigint);");
    await file("0002_b.sql", "CREATE TABLE b (id int);");

    await expect(run()).rejects.toBeInstanceOf(MigrationChangedError);
    expect(await tables()).not.toContain("b");
  });

  it("two processes starting at once apply each migration once", async () => {
    await file("0001_a.sql", "CREATE TABLE a (id int); SELECT pg_sleep(0.2);");
    await file("0002_b.sql", "CREATE TABLE b (id int);");
    const other = db.newPool();

    const [first, second] = await Promise.all([
      run(),
      run(other),
    ]);

    expect([...first, ...second].sort()).toEqual(["0001_a.sql", "0002_b.sql"]);
    expect(await tables()).toEqual(["a", "b", "schema_migrations"]);
  });
});
