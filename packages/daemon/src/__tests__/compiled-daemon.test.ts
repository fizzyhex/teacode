import { VOICE_OPTIONAL_DEPS } from "../mesh/daemon-build.ts";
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

/**
 * `bun build --compile` wraps a module in a lazy `init_x()` when it is also reached
 * through a dynamic import (pi-ai's lazy providers do that), and only static imports
 * of that module itself run the init: a re-export through pi-ai's root `export *`
 * doesn't. models.js then ran without its module state (telemetry's instrumentCache),
 * and every OpenAI-compatible stream on a compiled daemon failed with
 * "undefined is not an object (evaluating 'instrumentCache.get')".
 */
describe("compiled daemon: bundled module init", () => {
  test("pi-ai modules the daemon calls at runtime are initialised at startup", async () => {
    const out = await Bun.build({ entrypoints: [INDEX], target: "bun", minify: { syntax: true }, external: VOICE_OPTIONAL_DEPS });
    expect(out.success).toBe(true);
    const src = await out.outputs.find((o) => o.kind === "entry-point")!.text();
    const lines = src.split("\n");
    // init_x → the init_y()s it runs, and the file each wrapped module came from.
    const deps = new Map<string, string[]>();
    const file = new Map<string, string>();
    let cur: string | null = null;
    let lastFile = "";
    for (const l of lines) {
      if (l.startsWith("// ")) lastFile = l.slice(3).replace(/\\/g, "/");
      const m = /^var (init_\w+) = __esm\(/.exec(l);
      if (m) {
        cur = m[1];
        deps.set(cur, []);
        file.set(cur, lastFile);
        continue;
      }
      if (cur && l.startsWith("});")) cur = null;
      else if (cur) for (const c of l.matchAll(/\b(init_\w+)\(\)/g)) deps.get(cur)!.push(c[1]);
    }
    const seen = new Set<string>();
    const stack = lines.map((l) => /^(init_\w+)\(\);/.exec(l)?.[1]).filter((x): x is string => Boolean(x));
    // The entry loads the daemon with import()s that runDaemon awaits before it makes the engine:
    // what those init is initialised before anything is served too.
    const daemon = src.slice(src.indexOf("async function runDaemon"));
    const loads = [...daemon.slice(0, daemon.indexOf("new SessionEngine")).matchAll(/\b(init_\w+)\(\)/g)].map((m) => m[1]!);
    expect(loads).toContain("init_session_engine");
    stack.push(...loads);
    while (stack.length) {
      const x = stack.pop()!;
      if (seen.has(x)) continue;
      seen.add(x);
      stack.push(...(deps.get(x) ?? []));
    }
    const notInitialised = [...deps.keys()].filter((k) => !seen.has(k)).map((k) => file.get(k)!);
    for (const mod of ["pi-ai/dist/models.js", "pi-ai/dist/telemetry.js", "pi-ai/dist/utils/json-parse.js"]) {
      expect(notInitialised.filter((f) => f.endsWith(mod))).toEqual([]);
    }
  }, 60_000);
});
