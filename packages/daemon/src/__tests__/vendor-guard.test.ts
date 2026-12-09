import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadClaudeRules } from "../approvals/claude-rules.ts";
import { AgyAcpClient } from "../models/agy-acp.ts";
import { JsonlProcess } from "../models/native/jsonl-process.ts";
import { ModelRegistry } from "../models/registry.ts";
import { PROVIDER_CATALOG } from "../providers/catalog.ts";
import { runInstall } from "../providers/installers.ts";
import { readVersion } from "../providers/platform.ts";
import { allowVendorStub, assertVendorSpawnAllowed, clearVendorStubs, VendorSpawnRefused } from "../vendor-guard.ts";

/** Where a real vendor CLI would live: never under the temp folder. */
const REAL_INSTALL = process.platform === "win32" ? "C:\\Users\\someone\\AppData\\Roaming\\npm" : "/usr/local/bin";
const real = (name: string) => join(REAL_INSTALL, process.platform === "win32" ? `${name}.cmd` : name);

afterEach(() => clearVendorStubs());

describe("vendor spawn guard (tests never start a real vendor CLI)", () => {
  test("the preload put this run in test mode with isolated defaults", () => {
    expect(process.env.TEACODE_TEST).toBe("1");
    expect(process.env.TEACODE_DISABLE_NATIVE_PROVIDERS).toBe("1");
    expect(process.env.TEACODE_PORT).not.toBe("4789");
    for (const key of ["TEACODE_HOME", "TEACODE_CHAT_DIR", "TEACODE_TMP_DIR"]) {
      expect(process.env[key]).toBeTruthy();
      expect(process.env[key]!.startsWith(tmpdir())).toBe(true);
    }
  });

  test("refuses every catalog binary by bare name and by a real install path", () => {
    for (const spec of PROVIDER_CATALOG) {
      for (const bin of spec.binaries) {
        expect(() => assertVendorSpawnAllowed([bin, "acp"])).toThrow(VendorSpawnRefused);
        expect(() => assertVendorSpawnAllowed([real(bin)])).toThrow(VendorSpawnRefused);
      }
    }
    for (const bin of ["agy", "codex", "copilot", "claude", "gemini"]) {
      expect(() => assertVendorSpawnAllowed([bin])).toThrow(VendorSpawnRefused);
    }
  });

  test("refuses a vendor behind a shell wrapper (cmd /c codex.cmd app-server)", () => {
    expect(() => assertVendorSpawnAllowed(["cmd", "/c", "codex.cmd", "app-server"])).toThrow(VendorSpawnRefused);
    expect(() => assertVendorSpawnAllowed(["cmd.exe", "/d", "/c", real("copilot"), "--acp"])).toThrow(VendorSpawnRefused);
  });

  test("allows stubs: ordinary names, temp-folder paths and registered paths", () => {
    expect(() => assertVendorSpawnAllowed([process.execPath, "fixture.ts"])).not.toThrow();
    expect(() => assertVendorSpawnAllowed([join(tmpdir(), "mock-claude.exe")])).not.toThrow();
    expect(() => assertVendorSpawnAllowed([join(tmpdir(), "codex.cmd"), "app-server"])).not.toThrow();
    expect(() => assertVendorSpawnAllowed([real("agy")])).toThrow(VendorSpawnRefused);
    allowVendorStub(real("agy"));
    expect(() => assertVendorSpawnAllowed([real("agy")])).not.toThrow();
  });

  test("JsonlProcess (Claude Code, Codex, ACP transports) refuses before spawning", () => {
    expect(() => new JsonlProcess({ argv: ["codex", "app-server"], onMessage: () => {} })).toThrow(VendorSpawnRefused);
    expect(() => new JsonlProcess({ argv: [real("copilot"), "--acp"], onMessage: () => {} })).toThrow(VendorSpawnRefused);
  });

  test("a JsonlProcess on a stub script still runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teacode-guard-"));
    try {
      const script = join(dir, "echo.ts");
      writeFileSync(script, `console.log(JSON.stringify({ hello: 1 }));`);
      const got: unknown[] = [];
      const proc = new JsonlProcess({ argv: [process.execPath, script], onMessage: (m) => got.push(m) });
      await proc.exited;
      expect(got).toEqual([{ hello: 1 }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the agy client refuses to start the real agy, before touching its agent files", async () => {
    let wrote = false;
    const client = new AgyAcpClient("agy", "teacode", () => {
      wrote = true;
      return "";
    });
    await expect(client.start()).rejects.toThrow(VendorSpawnRefused);
    expect(wrote).toBe(false);
  });

  test("version probes, Claude rules and installers refuse too", async () => {
    expect(await readVersion(real("codex"))).toBeUndefined();
    await expect(loadClaudeRules("claude")).rejects.toThrow(VendorSpawnRefused);
    const codex = PROVIDER_CATALOG.find((p) => p.id === "codex")!;
    await expect(
      runInstall(codex, codex.install[0]!, new AbortController().signal, { update: () => {}, log: () => {} }),
    ).rejects.toThrow(VendorSpawnRefused);
  });

  test("a default registry probes no agy, vendor CLIs or local servers", async () => {
    const registry = new ModelRegistry();
    expect(registry.providers).toBeNull();
    expect(registry.openAICompat).toBeNull();
    await registry.detect();
    expect(registry.list().some((m) => m.provider === "agy")).toBe(false);
  });
});
