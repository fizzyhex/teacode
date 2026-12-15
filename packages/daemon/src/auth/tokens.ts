import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** 32 random bytes, base64url. Used for every bearer token the daemon issues. */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Short random id for devices and invites (not a secret). */
export function newId(prefix: string): string {
  return `${prefix}-${randomBytes(6).toString("hex")}`;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Constant-time comparison of a presented token against a stored SHA-256 hash.
 * Both sides are fixed-length digests, so timing reveals nothing about the token.
 */
export function tokenMatchesHash(token: string, storedHash: string): boolean {
  const a = new Uint8Array(Buffer.from(hashToken(token), "hex"));
  const b = new Uint8Array(Buffer.from(storedHash, "hex"));
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

/** Constant-time comparison of two plaintext tokens (hashed first so lengths match). */
export function tokensEqual(a: string, b: string): boolean {
  return tokenMatchesHash(a, hashToken(b));
}

/** Errors Windows gives while another handle (an antivirus scan, the indexer, a reader) has the target open. */
const TRANSIENT_RENAME = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_ATTEMPTS = 10;

/**
 * Write a private file atomically (tmp + rename) with mode 0600 (best effort on Windows).
 * Windows refuses the rename while another handle has the target open, so that is
 * retried with a growing backoff (about half a second in all), as writeFileAtomic does.
 */
export function writePrivateFileAtomic(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, data, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // Windows has no POSIX modes; the file still lives in the user's profile.
  }
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt < RENAME_ATTEMPTS - 1 && code && TRANSIENT_RENAME.has(code)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
        continue;
      }
      rmSync(tmp, { force: true });
      throw err;
    }
  }
}
