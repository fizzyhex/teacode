// The sandbox root's ACLs (sandbox/staging.ts), on a folder of the test's own
// with the real icacls: set once, off the daemon's thread, and left alone while
// they are as a complete run left them.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hardenFolders } from "../sandbox/staging.ts";

const scratch = mkdtempSync(join(tmpdir(), "teacode-acl-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe.skipIf(process.platform !== "win32")("the sandbox root's ACLs", () => {
  const icacls = (...args: string[]) => Bun.spawnSync([join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe"), ...args], { stdout: "ignore", stderr: "ignore" }).exitCode;
  const root = join(scratch, "sandbox");
  const record = join(scratch, "sandbox-acl.json");
  const acls = () => JSON.parse(readFileSync(record, "utf8")) as Record<string, string>;

  test("set the first time, without holding up the daemon; skipped after that", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    expect(await hardenFolders(root, record)).toBe(true);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(5);
    // Nothing inherited; Users read and run in the root, only list sessions and work.
    expect(acls()[root]).toMatch(/^D:P/);
    expect(acls()[root]).toContain("(A;OICI;0x1200a9;;;BU)");
    for (const name of ["sessions", "work"]) {
      const sddl = acls()[join(root, name)]!;
      expect(sddl).toMatch(/^D:P/);
      expect(sddl).toContain("(A;;0x1200a9;;;BU)");
      expect(sddl).not.toContain(";;;CO)");
    }
    expect(await hardenFolders(root, record)).toBe(false);
    // What goes in later doesn't change that.
    writeFileSync(join(root, "work", "a.txt"), "a");
    expect(await hardenFolders(root, record)).toBe(false);
  });

  test("a loosened ACL is set again; so is a run that was cut short", async () => {
    await hardenFolders(root, record);
    expect(icacls(join(root, "work"), "/grant", "*S-1-5-32-545:(OI)(CI)M")).toBe(0);
    expect(await hardenFolders(root, record)).toBe(true);
    expect(acls()[join(root, "work")]).toContain("(A;;0x1200a9;;;BU)");
    expect(acls()[join(root, "work")]).not.toMatch(/0x1301bf;;;BU/);
    expect(await hardenFolders(root, record)).toBe(false);
    rmSync(record);
    expect(await hardenFolders(root, record)).toBe(true);
    expect(existsSync(record)).toBe(true);
  });
});
