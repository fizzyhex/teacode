// Reading a sandboxed session's file from the daemon, outside the sandbox,
// without a link swap in between. Checking a path and then opening it is two
// steps: between them the sandbox can turn a folder of its own into a
// junction or symlink to somewhere it can't read (the user's profile,
// teacode's home), and the daemon would read that for it.
//
// So the file is opened first, and the open handle is what is checked: after
// the open, every component from the matching root down is lstat'ed (none may
// be a link) and the last one must be the very file the handle holds (same
// device and file id, which on Windows is the NTFS file index). A swap before
// the open shows as a different file; one after it shows as a link. The bytes
// are then read from that handle, never by path again. What reads the file
// later by path (an image in the model's context, a Discord upload) gets a
// snapshot of those bytes in a folder of the daemon's that no sandbox can
// write.

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { detectMediaType } from "../tools/file-tools.ts";

export class SandboxReadError extends Error {}

function key(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function realOrNull(p: string): string | null {
  try {
    return realpathSync.native(resolve(p));
  } catch {
    return null;
  }
}

/** The root `real` lies in (real paths both), or null. */
function rootOf(real: string, roots: readonly string[]): string | null {
  let best: string | null = null;
  for (const r of roots) {
    const rr = realOrNull(r);
    if (!rr) continue;
    const rel = relative(rr, real);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && key(resolve(rr, rel)) === key(real))) {
      if (!best || rr.length > best.length) best = rr;
    }
  }
  return best;
}

export interface VerifiedFile {
  /** Where the file really is (inside one of the roots). */
  realPath: string;
  bytes: Buffer;
  size: number;
}

/**
 * Reads `path` if, at the moment it is opened, it is a regular file inside
 * one of `roots` reached without a link below that root. Throws a
 * SandboxReadError otherwise. `maxBytes`: a bigger file is refused.
 */
export function readFileInRoots(
  path: string,
  roots: readonly string[],
  opts: { maxBytes?: number; /** Test seams: a swap between the steps. */ hooks?: { afterResolve?: () => void; afterOpen?: () => void } } = {},
): VerifiedFile {
  if (!isAbsolute(path)) throw new SandboxReadError(`not an absolute path: ${path}`);
  const real = realOrNull(path);
  if (!real) throw new SandboxReadError(`no such file: ${path}`);
  const root = rootOf(real, roots);
  if (!root) throw new SandboxReadError(`${path} is outside the session's folders`);
  opts.hooks?.afterResolve?.();
  // No-follow on the last component where the system has it; links above are caught below.
  const fd = openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    opts.hooks?.afterOpen?.();
    const held = fstatSync(fd, { bigint: true });
    if (!held.isFile()) throw new SandboxReadError(`${path} is not a regular file`);
    if (opts.maxBytes !== undefined && held.size > BigInt(opts.maxBytes)) throw new SandboxReadError(`${path} is too big`);
    // After the open: the path from the root down has no link, and ends at the file held.
    let cur = root;
    let last = lstatSync(cur, { bigint: true });
    for (const part of relative(root, real).split(sep).filter(Boolean)) {
      cur = join(cur, part);
      last = lstatSync(cur, { bigint: true });
      if (last.isSymbolicLink()) throw new SandboxReadError(`${path} goes through a link`);
    }
    if (last.dev !== held.dev || last.ino !== held.ino) throw new SandboxReadError(`${path} changed while it was opened`);
    const size = Number(held.size);
    const buf = new Uint8Array(size);
    let off = 0;
    while (off < size) {
      const n = readSync(fd, buf, off, size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return { realPath: real, bytes: Buffer.from(buf.buffer, 0, off), size: off };
  } finally {
    closeSync(fd);
  }
}

const SNAPSHOT_TTL_MS = 24 * 3600_000;

/** Drops snapshots older than a day (best effort). */
function prune(dir: string, now: number): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const p = join(dir, name);
    try {
      if (now - statSync(p).mtimeMs > SNAPSHOT_TTL_MS) rmSync(p, { recursive: true, force: true });
    } catch {
      // Gone
    }
  }
}

/**
 * The verified bytes of `path` (readFileInRoots) copied into `destDir`, a
 * folder of the daemon's that no sandbox can write, under the file's own
 * name: what later reads by path get in its place.
 */
export function snapshotFileInRoots(
  path: string,
  roots: readonly string[],
  destDir: string,
  opts: { maxBytes?: number } = {},
): VerifiedFile & { snapshotPath: string } {
  const file = readFileInRoots(path, roots, opts);
  const raw = new Uint8Array(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength);
  const digest = createHash("sha256").update(file.realPath).update("\0").update(raw).digest("hex").slice(0, 24);
  mkdirSync(destDir, { recursive: true });
  prune(destDir, Date.now());
  const dir = join(destDir, digest);
  mkdirSync(dir, { recursive: true });
  const snapshotPath = join(dir, basename(file.realPath));
  writeFileSync(snapshotPath, raw);
  return { ...file, snapshotPath };
}

/**
 * A sandboxed session's file for the built-in read tool: its verified bytes,
 * and for a media file (which the model's context reads later, by path) a
 * snapshot in `snapshotDir`.
 */
export function pinForRead(path: string, roots: readonly string[], snapshotDir: string): { bytes: Buffer; mediaPath?: string } {
  if (detectMediaType(path)) {
    const snap = snapshotFileInRoots(path, roots, snapshotDir);
    return { bytes: snap.bytes, mediaPath: snap.snapshotPath };
  }
  return { bytes: readFileInRoots(path, roots).bytes };
}
