import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { freshSchema, hasDatabase, TEST_DATABASE_URL } from "../test-support/db.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const tsx = fileURLToPath(new URL("../../node_modules/tsx/dist/cli.mjs", import.meta.url));

function runCli(env: Record<string, string | undefined>) {
  const result = spawnSync(process.execPath, [tsx, "src/db/migrate-cli.ts"], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

// `pnpm migrate` is the pre-deploy command on Railway.
describe("migrate command", () => {
  it("fails when DATABASE_URL is missing", () => {
    const { code, output } = runCli({ DATABASE_URL: "" });

    expect(code).toBe(1);
    expect(output).toContain("DATABASE_URL is not set");
  });

  it.runIf(hasDatabase)("fails without printing the password when it cannot connect", () => {
    const url = new URL(TEST_DATABASE_URL!);
    url.password = "WRONGSECRET123";

    const { code, output } = runCli({ DATABASE_URL: url.toString() });

    expect(code).toBe(1);
    expect(output).not.toContain("WRONGSECRET123");
  });

  // In its own schema, so it neither leaves tables behind nor depends on
  // what an earlier run applied.
  it.runIf(hasDatabase)("applies the project's migrations in a fresh schema and succeeds", async () => {
    const db = await freshSchema();
    try {
      const url = new URL(TEST_DATABASE_URL!);
      url.searchParams.set("options", `-c search_path=${db.schema}`);

      const { code, output } = runCli({ DATABASE_URL: url.toString() });

      expect(code).toBe(0);
      expect(output.trim()).toMatch(/^\[migrate\] (Up to date|Applied \d+ migration\(s\))$/m);
      const { rows } = await db.pool.query(
        "SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'schema_migrations'",
        [db.schema],
      );
      expect(rows).toHaveLength(1);
    } finally {
      await db.drop();
    }
  });
});
