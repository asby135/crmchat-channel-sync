import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import pg from "pg";
import { createPool, withTransaction, TransactionRolledBackError } from "./pool.js";
import { freshSchema, hasDatabase, TEST_DATABASE_URL, type TestSchema } from "../test-support/db.js";

describe.runIf(hasDatabase)("withTransaction", () => {
  let db: TestSchema;

  beforeEach(async () => {
    db = await freshSchema();
    await db.pool.query("CREATE TABLE t (v text)");
  });
  afterEach(() => db.drop());

  const values = async () => (await db.pool.query("SELECT v FROM t ORDER BY v")).rows.map((r) => r.v);

  it("commits what the callback wrote and returns its result", async () => {
    const result = await withTransaction(db.pool, async (client) => {
      await client.query("INSERT INTO t VALUES ('a'), ('b')");
      return 42;
    });

    expect(result).toBe(42);
    expect(await values()).toEqual(["a", "b"]);
  });

  it("rolls back everything when the callback throws", async () => {
    await expect(
      withTransaction(db.pool, async (client) => {
        await client.query("INSERT INTO t VALUES ('a')");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(await values()).toEqual([]);
  });

  // A callback that swallows a failed statement leaves the transaction
  // aborted; Postgres then answers COMMIT with ROLLBACK. That must not look
  // like a success, or a saved setting would silently vanish.
  it("fails when Postgres turned the COMMIT into a ROLLBACK", async () => {
    await expect(
      withTransaction(db.pool, async (client) => {
        await client.query("INSERT INTO t VALUES ('a')");
        await client.query("SELECT * FROM no_such_table").catch(() => {});
        return "looked fine";
      }),
    ).rejects.toBeInstanceOf(TransactionRolledBackError);

    expect(await values()).toEqual([]);
  });

  // Postgres restarting, a failover or a network drop while a transaction is
  // open used to emit an 'error' event nobody listened to: the whole process died.
  it("turns a connection lost mid-transaction into an error, not a crash", async () => {
    const admin = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
    try {
      await expect(
        withTransaction(db.pool, async (client) => {
          const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
          await admin.query("SELECT pg_terminate_backend($1)", [rows[0].pid]);
          await new Promise((resolve) => setTimeout(resolve, 100));
          await client.query("INSERT INTO t VALUES ('lost')");
        }),
      ).rejects.toThrow();
    } finally {
      await admin.end();
    }

    // The broken connection was thrown away, the pool keeps working.
    await expect(withTransaction(db.pool, async () => "still works")).resolves.toBe("still works");
    expect(await values()).toEqual([]);
  });

  it("returns every connection to the pool, also after failures", async () => {
    for (let i = 0; i < 10; i++) {
      await withTransaction(db.pool, async () => {
        throw new Error("boom");
      }).catch(() => {});
    }

    expect(db.pool.waitingCount).toBe(0);
    expect(db.pool.idleCount).toBe(db.pool.totalCount);
  });
});

describe.runIf(hasDatabase)("createPool", () => {
  let pool: pg.Pool | undefined;
  afterEach(async () => {
    vi.restoreAllMocks();
    await pool?.end();
    pool = undefined;
  });

  const setting = async (name: string) =>
    (await pool!.query<{ value: string }>(`SELECT current_setting('${name}') AS value`)).rows[0].value;

  it("sets server-side limits on every connection", async () => {
    pool = createPool(TEST_DATABASE_URL!);

    expect(await setting("statement_timeout")).toBe("15s");
    expect(await setting("idle_in_transaction_session_timeout")).toBe("10s");
  });

  it("lets the caller override a default", async () => {
    pool = createPool(TEST_DATABASE_URL!, { statement_timeout: 0 });

    expect(await setting("statement_timeout")).toBe("0");
  });

  it("survives an error on an idle connection", async () => {
    pool = createPool(TEST_DATABASE_URL!);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(() => pool!.emit("error", new Error("gone"))).not.toThrow();
    expect(log).toHaveBeenCalledWith("[db] Idle connection error:", "gone");
  });
});

describe("createPool options", () => {
  it("bounds every wait on the client side too", () => {
    const pool = createPool("postgres://u:p@localhost:1/db");
    const o = pool.options as pg.PoolConfig;

    expect(o.keepAlive).toBe(true);
    expect(o.query_timeout).toBeGreaterThan(o.statement_timeout as number);
    expect(o.connectionTimeoutMillis).toBe(5_000);
    return pool.end();
  });

  it("takes its size from DATABASE_POOL_MAX", () => {
    vi.stubEnv("DATABASE_POOL_MAX", "4");
    const pool = createPool("postgres://u:p@localhost:1/db");
    vi.unstubAllEnvs();

    expect(pool.options.max).toBe(4);
    return pool.end();
  });
});
