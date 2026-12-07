import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccessStore } from "../auth/access-store.ts";
import { teacodeMcpServer } from "../models/native/common.ts";
import { bunScriptCommand, selfCommand } from "../runtime.ts";
import { ensureTeacodeBinShims } from "../tools/bin-shims.ts";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "teacode-compiled-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  delete process.env.TEACODE_FORCE_COMPILED;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const INDEX = join(import.meta.dir, "..", "index.ts");

describe("compiled daemon: helpers run the binary itself", () => {
  test("dev mode is unchanged: bun run <script>", () => {
    process.env.TEACODE_FORCE_COMPILED = "0";
    expect(selfCommand("mcp-bash", "/src/tools/mcp-bash-server.ts")).toEqual({
      command: process.execPath,
      args: ["run", "/src/tools/mcp-bash-server.ts"],
    });
    const spec = teacodeMcpServer("http://127.0.0.1:1", { sessionId: "s1" } as never);
    expect(spec?.args[0]).toBe("run");
    expect(spec?.args[1]).toMatch(/mcp-bash-server\.ts$/);
    expect(bunScriptCommand()).toEqual({ cmd: "bun", prefix: [] });
    const bin = ensureTeacodeBinShims(tempDir());
    expect(readFileSync(join(bin, "tc"), "utf8")).toMatch(/" run ".*teacode-cli\.ts" "\$@"\n$/);
  });

  test("compiled: `teacode-daemon mcp-bash` and `teacode-daemon tc`", () => {
    process.env.TEACODE_FORCE_COMPILED = "1";
    const spec = teacodeMcpServer("http://127.0.0.1:1", { sessionId: "s1" } as never);
    expect(spec).toMatchObject({ name: "teacode", command: process.execPath, args: ["mcp-bash"] });
    const bin = ensureTeacodeBinShims(tempDir());
    expect(readFileSync(join(bin, "tc"), "utf8")).toEndWith(` tc "$@"\n`);
    if (process.platform === "win32") {
      expect(readFileSync(join(bin, "tc.cmd"), "utf8")).toBe(`@echo off\r\n"${process.execPath}" tc %*\r\n`);
    }
  });
});

describe("subcommands (from source)", () => {
  function run(args: string[], home: string) {
    return Bun.spawnSync([process.execPath, "run", INDEX, ...args], {
      env: { ...process.env, TEACODE_HOME: home, TEACODE_CHAT_DIR: join(home, "chat"), TEACODE_TMP_DIR: join(home, "tmp") },
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  test("--version, mint-device (a real owner device a running daemon accepts), available-to-devices, serve-url", () => {
    const home = tempDir();
    const running = new AccessStore(home);
    expect(run(["--version"], home).stdout.toString().trim()).toMatch(/^\d+\.\d+\.\d+/);

    const minted = run(["mint-device", "--name", "laptop"], home);
    expect(minted.exitCode).toBe(0);
    const out = JSON.parse(minted.stdout.toString()) as { token: string; deviceId: string; identity: { teacode: boolean } };
    expect(out.identity.teacode).toBe(true);
    // The already-open store (a running daemon) sees the device minted by another process.
    expect(running.match(out.token)).toEqual({ kind: "owner", deviceId: out.deviceId });
    expect(running.getDevice(out.deviceId)).toMatchObject({ name: "laptop", kind: "daemon" });

    expect(run(["available-to-devices", "on"], home).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).availableToDevices).toBe(true);
    expect(run(["serve-url"], home).exitCode).toBe(1);
  });
});
