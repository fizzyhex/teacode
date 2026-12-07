// Every name a hard-linked file goes by. A hard link inside a session's folder
// is the same file as its other names, wherever they are, so a share-link
// guest may only read one whose every name sits inside that folder.
//
// Windows lists a file's names with FindFirstFileNameW / FindNextFileNameW;
// elsewhere there is no cheap way to list them, and the answer is null.

import { parse } from "node:path";

type Kernel32 = {
  FindFirstFileNameW(name: Uint8Array, flags: number, length: Uint32Array, out: Uint8Array): bigint | number;
  FindNextFileNameW(handle: bigint | number, length: Uint32Array, out: Uint8Array): number;
  FindClose(handle: bigint | number): number;
};

let kernel32: Kernel32 | null | undefined;

async function loadKernel32(): Promise<Kernel32 | null> {
  if (kernel32 !== undefined) return kernel32;
  if (process.platform !== "win32") return (kernel32 = null);
  try {
    const { dlopen, FFIType } = await import("bun:ffi");
    const lib = dlopen("kernel32.dll", {
      FindFirstFileNameW: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.u64 },
      FindNextFileNameW: { args: [FFIType.u64, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      FindClose: { args: [FFIType.u64], returns: FFIType.i32 },
    });
    kernel32 = lib.symbols as unknown as Kernel32;
  } catch {
    kernel32 = null;
  }
  return kernel32;
}

const INVALID_HANDLE = 0xffffffffffffffffn;
/** Long enough for any path (32767 UTF-16 units). */
const NAME_UNITS = 32768;

function wide(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(`${s}\0`, "utf16le"));
}

/** The NUL-terminated UTF-16 string at the start of `buf`. */
function fromWide(buf: Uint8Array): string {
  const s = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString("utf16le");
  const end = s.indexOf("\0");
  return end < 0 ? s : s.slice(0, end);
}

/**
 * Every path the file at `path` (an absolute, canonical local path) is known
 * by, or null when they can't be listed (not Windows, or the call failed).
 */
export async function hardLinkNames(path: string): Promise<string[] | null> {
  const k = await loadKernel32();
  if (!k) return null;
  const root = parse(path).root.replace(/[\\/]+$/, "");
  if (!/^[A-Za-z]:$/.test(root)) return null;
  const out = new Uint8Array(NAME_UNITS * 2);
  const units = new Uint32Array([NAME_UNITS]);
  const handle = BigInt(k.FindFirstFileNameW(wide(path), 0, units, out));
  if (handle === INVALID_HANDLE || handle === 0n) return null;
  const names: string[] = [];
  try {
    for (let guard = 0; guard < 4096; guard++) {
      names.push(`${root}${fromWide(out)}`);
      out.fill(0);
      units[0] = NAME_UNITS;
      if (!k.FindNextFileNameW(handle, units, out)) break;
    }
  } finally {
    k.FindClose(handle);
  }
  return names;
}
