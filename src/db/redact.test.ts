import { describe, it, expect } from "vitest";
import { redactConnection } from "./redact.js";

describe("redactConnection", () => {
  const url = "postgres://bot:s3cr%40tPass@db.internal:5432/app";

  it("hides the whole connection string", () => {
    expect(redactConnection(`cannot connect to ${url}`, url)).toBe("cannot connect to <DATABASE_URL>");
  });

  it("hides the password on its own, as written and decoded", () => {
    const text = redactConnection("auth failed with s3cr%40tPass and s3cr@tPass", url);

    expect(text).not.toContain("s3cr%40tPass");
    expect(text).not.toContain("s3cr@tPass");
    expect(text).toBe("auth failed with <password> and <password>");
  });

  it("leaves other text alone", () => {
    expect(redactConnection('password authentication failed for user "bot"', url)).toBe(
      'password authentication failed for user "bot"',
    );
  });

  it("copes with a connection string that is not a URL", () => {
    expect(redactConnection("x", "not a url")).toBe("x");
  });
});
