import pg from "pg";

/** Postgres answered COMMIT with ROLLBACK: nothing the callback wrote was saved. */
export class TransactionRolledBackError extends Error {
  constructor() {
    super("The transaction was rolled back by the database: a statement inside it failed");
    this.name = "TransactionRolledBackError";
  }
}

/**
 * A Postgres pool with limits on both sides, so a stuck database or a dead
 * network never hangs a handler:
 * - server side: statement_timeout, idle_in_transaction_session_timeout
 * - client side: query_timeout (for a connection that stopped answering),
 *   connectionTimeoutMillis, TCP keep-alive
 * Size from DATABASE_POOL_MAX (default 10). During a deploy two versions run
 * side by side, so keep 2 x max + 1 (the migrator) under the server's limit.
 */
export function createPool(connectionString: string, options: pg.PoolConfig = {}): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max: Number(process.env.DATABASE_POOL_MAX) || 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 10_000,
    query_timeout: 20_000,
    keepAlive: true,
    ...options,
  });
  // An idle client that loses its connection emits here; without a listener
  // the process would crash. The next query gets a fresh connection.
  pool.on("error", (err) => {
    console.error("[db] Idle connection error:", err.message);
  });
  return pool;
}

/**
 * A checked-out client with its own 'error' listener. pg-pool removes its idle
 * listener while a client is checked out, so without this a connection lost
 * mid-query (restart, failover, network) crashes the process.
 * `release()` throws the connection away if it broke or its cleanup failed.
 */
export async function checkout(pool: pg.Pool): Promise<{
  client: pg.PoolClient;
  release: (broken?: unknown) => void;
}> {
  const client = await pool.connect();
  let lost: Error | undefined;
  const onError = (err: Error) => {
    lost = err;
    console.error("[db] Connection lost while in use:", err.message);
  };
  client.on("error", onError);
  return {
    client,
    release(broken?: unknown) {
      client.removeListener("error", onError);
      const reason = lost ?? broken;
      client.release(reason ? (reason instanceof Error ? reason : new Error(String(reason))) : undefined);
    },
  };
}

/**
 * Run `fn` in one transaction on an already checked-out client. Commits on
 * success, rolls back on any throw. Returns whether the client is still
 * usable. Keep only database work inside `fn`: a slow network call would
 * hold the connection and its row locks.
 */
export async function inTransaction<T>(
  client: pg.PoolClient,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<{ result: T } | { error: unknown; broken: boolean }> {
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    const commit = await client.query("COMMIT");
    if (commit.command !== "COMMIT") return { error: new TransactionRolledBackError(), broken: false };
    return { result };
  } catch (error) {
    const rolledBack = await client.query("ROLLBACK").then(
      () => true,
      () => false,
    );
    return { error, broken: !rolledBack };
  }
}

/** Run `fn` in one transaction: commit on success, roll back on any throw. */
export async function withTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const { client, release } = await checkout(pool);
  const outcome = await inTransaction(client, fn);
  if ("result" in outcome) {
    release();
    return outcome.result;
  }
  release(outcome.broken ? outcome.error : undefined);
  throw outcome.error;
}
