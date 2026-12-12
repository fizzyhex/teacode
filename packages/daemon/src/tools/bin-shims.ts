import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isCompiled } from "../runtime.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_SCRIPT_PATH = resolve(__dirname, "teacode-cli.ts");
/** The bundled CLI's file name in the bin dir. */
const CLI_BUNDLE_NAME = "tc.js";

function toPosixPath(p: string): string {
  // Convert C:\foo\bar -> /c/foo/bar for Git Bash / MSYS2 compatibility
  const norm = p.replace(/\\/g, "/");
  if (/^[a-zA-Z]:\//.test(norm)) {
    return `/${norm[0]!.toLowerCase()}${norm.slice(2)}`;
  }
  return norm;
}

/** The `tc`/`teacode` shims that run `script` with this bun (`bun run`, which also takes TypeScript). */
function shimsFor(script: string): { sh: string; cmd: string } {
  const bunExec = process.execPath || "bun";
  return {
    // Use LF line endings explicitly so Git Bash on Windows executes cleanly.
    // `/bin/sh`, never `/usr/bin/env bash`: on Windows that searches PATH,
    // where System32's bash.exe (the WSL launcher) can come before Git's and
    // fail every call when no distro is installed.
    sh: `#!/bin/sh\nexec "${toPosixPath(bunExec)}" run "${toPosixPath(script)}" "$@"\n`,
    cmd: `@echo off\r\n"${bunExec}" run "${script}" %*\r\n`,
  };
}

/** Write a file whole: a shell running the old one never reads half of the new one. */
function writeAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, content, { encoding: "utf8" });
  try {
    renameSync(tmp, path);
  } catch (err) {
    // Windows refuses to replace a file another process has open: keep the old one.
    rmSync(tmp, { force: true });
    throw err;
  }
}

function writeShims(binDir: string, shims: { sh: string; cmd: string }, atomic: boolean): void {
  const write = atomic ? writeAtomic : (p: string, c: string) => writeFileSync(p, c, { encoding: "utf8" });
  for (const name of ["teacode", "tc"]) {
    const shPath = join(binDir, name);
    write(shPath, shims.sh);
    try {
      chmodSync(shPath, 0o755);
    } catch {
      // chmod may be a no-op on Windows
    }
    if (process.platform === "win32") {
      write(join(binDir, `${name}.cmd`), shims.cmd);
    }
  }
}

let cliBundle: Promise<string | null> | undefined;
/** Per bin dir: whether its shims switched to the bundle. */
const bundled = new Map<string, Promise<boolean>>();

/**
 * The tc CLI bundled into one plain JS file, built once per daemon process.
 * `bun run teacode-cli.ts` resolves and transpiles its TypeScript imports on
 * every call; the bundle starts about 40% faster (~56 vs ~88 ms on Windows),
 * and every agent command that runs `tc` pays that start.
 */
function bundleCli(): Promise<string | null> {
  cliBundle ??= Bun.build({ entrypoints: [CLI_SCRIPT_PATH], target: "bun" })
    .then(async (out) => (out.success && out.outputs[0] ? await out.outputs[0].text() : null))
    .catch(() => null);
  return cliBundle;
}

/**
 * Ensures `teacode` and `tc` executable shims exist in `binDir` so any `bash`
 * command spawned by teacode can invoke `teacode` / `tc` directly on PATH.
 * From source they first run the CLI's TypeScript, then switch to a bundle of
 * it once that is built (`whenBundled` settles then).
 */
export function ensureTeacodeBinShims(binDir: string): string {
  mkdirSync(binDir, { recursive: true });

  if (isCompiled()) {
    // The compiled daemon has no source tree: it is the CLI too (`teacode-daemon tc`).
    writeShims(
      binDir,
      {
        sh: `#!/bin/sh\nexec "${toPosixPath(process.execPath)}" tc "$@"\n`,
        cmd: `@echo off\r\n"${process.execPath}" tc %*\r\n`,
      },
      false,
    );
    return binDir;
  }

  writeShims(binDir, shimsFor(CLI_SCRIPT_PATH), false);
  if (process.env.TEACODE_CLI_BUNDLE !== "0") {
    bundled.set(
      binDir,
      bundleCli().then((code) => {
        if (!code) return false;
        try {
          const bundlePath = join(binDir, CLI_BUNDLE_NAME);
          writeAtomic(bundlePath, code);
          writeShims(binDir, shimsFor(bundlePath), true);
          return true;
        } catch {
          // The bin dir went away (a test's) or a shim is busy: the source shims still work.
          return false;
        }
      }),
    );
  }
  return binDir;
}

/** The tc CLI as one JS file (null when it can't be built): what sandboxed shells run `tc` with from source. */
export function buildCliBundle(): Promise<string | null> {
  return bundleCli();
}

/** Settles once `binDir`'s shims run the bundled CLI (true) or keep running the source (false). */
export function whenBundled(binDir: string): Promise<boolean> {
  return bundled.get(binDir) ?? Promise.resolve(false);
}
