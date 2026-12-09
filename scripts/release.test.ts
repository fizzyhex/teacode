import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { windowsVersion } from "../packages/daemon/src/mesh/daemon-build.ts";
import { securityDir, unsignedCopy } from "./release.ts";

/** A 4 KiB PE32+ image, and where its security directory entry sits. */
function tinyPe(): { buf: Buffer; entry: number } {
  const buf = Buffer.alloc(4096);
  buf.write("MZ", 0, "latin1");
  buf.writeUInt32LE(64, 0x3c);
  buf.write("PE\0\0", 64, "latin1");
  buf.writeUInt16LE(0x20b, 64 + 24);
  return { buf, entry: 64 + 24 + 112 + 32 };
}

describe("release signing helpers", () => {
  test("a signed exe goes into the setup without its signature", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "teacode-release-test-"));
    try {
      const { buf, entry } = tinyPe();
      const signed = Buffer.concat([buf, Buffer.alloc(40, 0xab)]);
      signed.writeUInt32LE(4096, entry);
      signed.writeUInt32LE(40, entry + 4);
      expect(securityDir(signed)).toEqual({ entry, at: 4096, size: 40 });
      const exe = path.join(dir, "signed.exe");
      writeFileSync(exe, signed);
      const out = unsignedCopy(exe, path.join(dir, "stub.exe"));
      expect(out).toBe(path.join(dir, "stub.exe"));
      expect(readFileSync(out).equals(buf)).toBe(true);

      const plain = path.join(dir, "plain.exe");
      writeFileSync(plain, buf);
      expect(unsignedCopy(plain, path.join(dir, "unused.exe"))).toBe(plain);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("not a PE image", () => {
    expect(securityDir(Buffer.from("hello world, this is not an executable at all....................."))).toBeNull();
  });

  test("version resources hold four numbers", () => {
    expect(windowsVersion("0.0.1")).toBe("0.0.1.0");
    expect(windowsVersion("1.2.3-beta.4")).toBe("1.2.3.4");
  });
});
