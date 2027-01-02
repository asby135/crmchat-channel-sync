/**
 * Encryption at rest for secrets: CRMChat API keys, ad platform tokens,
 * webhook secrets. AES-256-GCM, one way for all of them.
 *
 *   stored value = "v<version>:<iv>:<tag>:<ciphertext>"   (base64 parts,
 *                   IV 12 bytes, tag 16 bytes, both checked on read)
 *
 * Keys come from ENCRYPTION_KEYS, "1:<base64 32 bytes>,2:<...>". Every listed
 * key can decrypt; ENCRYPTION_WRITE_VERSION picks the one new values use and
 * is required once there are two. Rotation is two deploys, because the old
 * and the new version run side by side during a deploy:
 *   1. add key 2, keep writing with 1   (both versions read everything)
 *   2. set the write version to 2
 * A key is retired only after no stored value uses it (see keyVersion).
 *
 * `context` names where the value lives and is authenticated with it, so a
 * value copied to another row or column does not decrypt. Build it with
 * secretContext and the row's own primary key, never an outside ID that can
 * change (a Telegram chat ID does when a group becomes a supergroup).
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Exactly 32 bytes of canonical base64. */
const KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;
const VERSION_PATTERN = /^[1-9]\d{0,5}$/;

/** Never carries the secret, the key or the stored value. */
export class DecryptionError extends Error {
  constructor(reason: string) {
    super(`Could not decrypt a stored secret: ${reason}`);
    this.name = "DecryptionError";
  }
}

export interface Cipher {
  encrypt(plaintext: string, context: string): string;
  decrypt(stored: string, context: string): string;
}

function parseKeys(spec: string): Map<number, Buffer> {
  const keys = new Map<number, Buffer>();
  for (const part of spec.split(",").map((p) => p.trim()).filter(Boolean)) {
    const match = part.match(/^([^:]+):(.+)$/);
    if (!match) throw new Error("ENCRYPTION_KEYS must look like 1:<base64>,2:<base64>");
    if (!VERSION_PATTERN.test(match[1])) {
      throw new Error("Encryption key version must be a whole number from 1 to 999999");
    }
    const version = Number(match[1]);
    if (!KEY_PATTERN.test(match[2])) {
      const length = Buffer.from(match[2], "base64").length;
      throw new Error(
        length === 32
          ? `Encryption key version ${version} is not exact base64 (a stray character?)`
          : `Encryption key version ${version} must be 32 bytes of base64, got ${length} bytes`,
      );
    }
    if (keys.has(version)) throw new Error(`Encryption key version ${version} is listed twice`);
    keys.set(version, Buffer.from(match[2], "base64"));
  }
  if (keys.size === 0) throw new Error("ENCRYPTION_KEYS holds no key");
  return keys;
}

/** Decode base64 only if it is exactly what we would have written. */
function strictBase64(text: string, bytes?: number): Buffer | null {
  const buf = Buffer.from(text, "base64");
  if (buf.toString("base64") !== text) return null;
  if (bytes !== undefined && buf.length !== bytes) return null;
  return buf;
}

/** The key version a stored value was made with, or null if it is not one. */
export function keyVersion(stored: string): number | null {
  const match = stored.match(/^v([1-9]\d{0,5}):[^:]*:[^:]*:[^:]*$/);
  return match ? Number(match[1]) : null;
}

export function createCipher(spec: string, writeVersion?: number): Cipher {
  const keys = parseKeys(spec);
  if (writeVersion === undefined) {
    if (keys.size > 1) {
      throw new Error("Several encryption keys are set: choose the one to write with in ENCRYPTION_WRITE_VERSION");
    }
    writeVersion = [...keys.keys()][0];
  }
  const writeKey = keys.get(writeVersion);
  if (!writeKey) throw new Error(`No encryption key for write version ${writeVersion}`);
  const version = writeVersion;

  return {
    encrypt(plaintext, context) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(ALGORITHM, writeKey, iv, { authTagLength: TAG_BYTES });
      cipher.setAAD(Buffer.from(context, "utf8"));
      const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [`v${version}`, iv.toString("base64"), tag.toString("base64"), data.toString("base64")].join(":");
    },

    decrypt(stored, context) {
      const v = keyVersion(stored);
      if (v === null) throw new DecryptionError("not an encrypted value");
      const [, ivText, tagText, dataText] = stored.split(":");
      const iv = strictBase64(ivText, IV_BYTES);
      const tag = strictBase64(tagText, TAG_BYTES);
      const data = strictBase64(dataText);
      if (!iv || !tag || !data) throw new DecryptionError("not an encrypted value");
      const key = keys.get(v);
      if (!key) throw new DecryptionError(`key version ${v} is not configured`);
      try {
        const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
        decipher.setAAD(Buffer.from(context, "utf8"));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
      } catch {
        throw new DecryptionError("wrong key, wrong place or changed value");
      }
    },
  };
}

/** The cipher from ENCRYPTION_KEYS and ENCRYPTION_WRITE_VERSION; throws at start if either is bad. */
export function cipherFromEnv(env: NodeJS.ProcessEnv = process.env): Cipher {
  const spec = env.ENCRYPTION_KEYS;
  if (!spec) throw new Error("ENCRYPTION_KEYS is not set");
  const write = env.ENCRYPTION_WRITE_VERSION?.trim();
  if (write && !VERSION_PATTERN.test(write)) {
    throw new Error("ENCRYPTION_WRITE_VERSION must be the number of one of the ENCRYPTION_KEYS");
  }
  return createCipher(spec, write ? Number(write) : undefined);
}

/** "table.column:rowId" with names that cannot collide. Use the row's primary key. */
export function secretContext(table: string, column: string, rowId: string | number): string {
  const name = /^[a-z][a-z0-9_]*$/;
  if (!name.test(table) || !name.test(column)) {
    throw new Error("secretContext takes lower-case table and column names");
  }
  return `${table}.${column}:${rowId}`;
}
