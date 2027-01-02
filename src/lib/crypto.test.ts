import { describe, it, expect } from "vitest";
import { randomBytes } from "node:crypto";
import { createCipher, cipherFromEnv, DecryptionError, keyVersion, secretContext } from "./crypto.js";

const key = () => randomBytes(32).toString("base64");
const k1 = key();
const k2 = key();

describe("createCipher", () => {
  it("round-trips a secret", () => {
    const c = createCipher(`1:${k1}`);

    const stored = c.encrypt("sk_live_secret", "channels.api_key:-100123");

    expect(stored).not.toContain("sk_live_secret");
    expect(c.decrypt(stored, "channels.api_key:-100123")).toBe("sk_live_secret");
  });

  it("gives a different value each time for the same secret", () => {
    const c = createCipher(`1:${k1}`);

    expect(c.encrypt("same", "ctx")).not.toBe(c.encrypt("same", "ctx"));
  });

  it("encrypts with the chosen write version and names it in the value", () => {
    expect(createCipher(`1:${k1},2:${k2}`, 2).encrypt("x", "ctx").startsWith("v2:")).toBe(true);
    expect(createCipher(`1:${k1},2:${k2}`, 1).encrypt("x", "ctx").startsWith("v1:")).toBe(true);
  });

  it("still reads values made with an older key", () => {
    const old = createCipher(`1:${k1}`).encrypt("old secret", "ctx");

    expect(createCipher(`1:${k1},2:${k2}`, 2).decrypt(old, "ctx")).toBe("old secret");
  });

  // Rotation in two deploys: add key 2 while still writing 1, then switch.
  // Otherwise the old version, still running during the deploy, cannot read
  // what the new one writes.
  it("needs an explicit write version once there is more than one key", () => {
    expect(() => createCipher(`1:${k1},2:${k2}`)).toThrow(/ENCRYPTION_WRITE_VERSION/);
  });

  it("rejects a write version that has no key", () => {
    expect(() => createCipher(`1:${k1}`, 2)).toThrow(/version 2/);
  });

  it("tells which key a stored value was made with", () => {
    const c = createCipher(`1:${k1},2:${k2}`, 1);

    expect(keyVersion(c.encrypt("x", "ctx"))).toBe(1);
    expect(keyVersion("not encrypted")).toBeNull();
  });

  it("round-trips non-ASCII text", () => {
    const c = createCipher(`1:${k1}`);

    expect(c.decrypt(c.encrypt("ключ 🔑", "контекст"), "контекст")).toBe("ключ 🔑");
  });

  it("refuses a value whose key version is not configured", () => {
    const stored = createCipher(`2:${k2}`).encrypt("x", "ctx");

    expect(() => createCipher(`1:${k1}`).decrypt(stored, "ctx")).toThrow(DecryptionError);
  });

  it("refuses a value made with another key of the same version", () => {
    const stored = createCipher(`1:${k1}`).encrypt("x", "ctx");

    expect(() => createCipher(`1:${k2}`).decrypt(stored, "ctx")).toThrow(DecryptionError);
  });

  it("refuses a changed value", () => {
    const c = createCipher(`1:${k1}`);
    const stored = c.encrypt("x", "ctx");
    const [v, iv, tag, data] = stored.split(":");
    const flipped = Buffer.from(data, "base64");
    flipped[0] ^= 1;

    expect(() => c.decrypt([v, iv, tag, flipped.toString("base64")].join(":"), "ctx")).toThrow(
      DecryptionError,
    );
  });

  it("refuses a value moved to another row", () => {
    const c = createCipher(`1:${k1}`);
    const stored = c.encrypt("x", "channels.api_key:-100123");

    expect(() => c.decrypt(stored, "channels.api_key:-100999")).toThrow(DecryptionError);
  });

  // Node accepts GCM tags shorter than 16 bytes unless told otherwise: a
  // 4-byte tag would make forging a stored value a 2^32 job.
  it("refuses a value whose tag was shortened", () => {
    const c = createCipher(`1:${k1}`);
    const [v, iv, tag, data] = c.encrypt("x", "ctx").split(":");
    for (const bytes of [4, 8, 12, 15]) {
      const short = Buffer.from(tag, "base64").subarray(0, bytes).toString("base64");
      expect(() => c.decrypt([v, iv, short, data].join(":"), "ctx")).toThrow(DecryptionError);
    }
  });

  it("refuses a value whose IV was changed or resized", () => {
    const c = createCipher(`1:${k1}`);
    const [v, iv, tag, data] = c.encrypt("x", "ctx").split(":");
    const flipped = Buffer.from(iv, "base64");
    flipped[0] ^= 1;

    expect(() => c.decrypt([v, flipped.toString("base64"), tag, data].join(":"), "ctx")).toThrow(DecryptionError);
    expect(() => c.decrypt([v, Buffer.alloc(1).toString("base64"), tag, data].join(":"), "ctx")).toThrow(
      DecryptionError,
    );
  });

  it("refuses parts that are not exact base64", () => {
    const c = createCipher(`1:${k1}`);
    const [v, iv, tag, data] = c.encrypt("x", "ctx").split(":");

    expect(() => c.decrypt([v, `${iv}!`, tag, data].join(":"), "ctx")).toThrow(DecryptionError);
  });

  it("refuses a malformed value", () => {
    const c = createCipher(`1:${k1}`);

    expect(() => c.decrypt("sk_not_encrypted", "ctx")).toThrow(DecryptionError);
  });

  it("never puts the secret or the key into an error message", () => {
    const stored = createCipher(`1:${k1}`).encrypt("sk_live_secret", "ctx");
    let message = "";
    try {
      createCipher(`1:${k2}`).decrypt(stored, "ctx");
    } catch (err) {
      message = String(err);
    }

    expect(message).not.toContain("sk_live_secret");
    expect(message).not.toContain(k1);
    expect(message).not.toContain(k2);
  });

  it("rejects a key that is not 32 bytes", () => {
    expect(() => createCipher(`1:${randomBytes(16).toString("base64")}`)).toThrow(/32 bytes/);
  });

  it("rejects an empty or malformed key list", () => {
    expect(() => createCipher("")).toThrow();
    expect(() => createCipher(`one:${k1}`)).toThrow();
    expect(() => createCipher(`1:${k1},1:${k2}`)).toThrow(/twice/);
  });

  // Node's base64 decoder skips characters it does not know, so a typo can
  // still give 32 bytes, just different ones than the copy in the password manager.
  it("rejects a key with a stray character even if it still decodes to 32 bytes", () => {
    expect(() => createCipher(`1:${k1.slice(0, 20)}"${k1.slice(20)}`)).toThrow(/base64/);
  });

  it("rejects two keys glued together without a comma", () => {
    expect(() => createCipher(`1:${k1}2:${k2}`)).toThrow();
  });

  it("rejects a key version that is not a small positive integer", () => {
    expect(() => createCipher(`0:${k1}`)).toThrow(/version/);
    expect(() => createCipher(`1000000000000000000000:${k1}`)).toThrow(/version/);
  });

  it("accepts spaces and a trailing comma around keys", () => {
    const c = createCipher(` 1:${k1} , `);

    expect(c.decrypt(c.encrypt("x", "ctx"), "ctx")).toBe("x");
  });
});

describe("cipherFromEnv", () => {
  it("fails at start without ENCRYPTION_KEYS", () => {
    expect(() => cipherFromEnv({})).toThrow(/ENCRYPTION_KEYS is not set/);
  });

  it("reads the keys and the write version from the environment", () => {
    const c = cipherFromEnv({ ENCRYPTION_KEYS: `1:${k1},2:${k2}`, ENCRYPTION_WRITE_VERSION: "1" });

    expect(c.encrypt("x", "ctx").startsWith("v1:")).toBe(true);
  });

  it("rejects a write version that is not a number", () => {
    expect(() => cipherFromEnv({ ENCRYPTION_KEYS: `1:${k1}`, ENCRYPTION_WRITE_VERSION: "one" })).toThrow(
      /ENCRYPTION_WRITE_VERSION/,
    );
  });
});

describe("secretContext", () => {
  // Bound to the row's own primary key: a Telegram chat ID can change (a group
  // becoming a supergroup), and then the secret would no longer decrypt.
  it("names table, column and row", () => {
    expect(secretContext("channels", "api_key", 42)).toBe("channels.api_key:42");
  });

  it("refuses names that would make two places look the same", () => {
    expect(() => secretContext("chan:nels", "api_key", 1)).toThrow();
    expect(() => secretContext("channels", "api.key", 1)).toThrow();
  });
});
