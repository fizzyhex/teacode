import { dirname, join } from "node:path";

/**
 * How this daemon is running: from source under `bun run` (dev), or as the
 * single `bun build --compile` binary (`teacode-daemon[.exe]`, installed on
 * other machines by the SSH installer). A compiled binary has no `bun` and no
 * source tree next to it, so helper processes run the binary itself with a
 * subcommand instead of `bun run <file>.ts`.
 */

/** Entry points of a compiled binary live in Bun's embedded filesystem. */
export function isCompiledPath(path: string): boolean {
  const p = path.replace(/\\/g, "/");
  return p.startsWith("/$bunfs/") || /^[A-Za-z]:\/~BUN\//.test(p);
}

/** True inside a `bun build --compile` binary. TEACODE_FORCE_COMPILED=1/0 overrides (tests). */
export function isCompiled(): boolean {
  const forced = process.env.TEACODE_FORCE_COMPILED;
  if (forced === "1") return true;
  if (forced === "0") return false;
  return isCompiledPath(Bun.main) || isCompiledPath(import.meta.url.replace(/^file:\/\//, ""));
}

/** The directory the compiled binary sits in (where `pwa/` is shipped). */
export function executableDir(): string {
  return dirname(process.execPath);
}

/** Subcommands the compiled binary answers to (see index.ts). */
export type SelfSubcommand = "mcp-bash" | "tc" | "run-script" | "sandbox-worker" | "voice-worker";

/**
 * Argv that runs one of the daemon's own helper tools. Dev: `bun run <script>`
 * (unchanged). Compiled: `<teacode-daemon> <subcommand>`.
 */
export function selfCommand(sub: SelfSubcommand, devScript: string): { command: string; args: string[] } {
  if (isCompiled()) return { command: process.execPath, args: [sub] };
  return { command: process.execPath || "bun", args: ["run", devScript] };
}

/**
 * How to run a user's `.ts`/`.js` script: `bun`, or in a compiled daemon on a
 * machine without bun, the daemon's own `run-script` subcommand.
 */
export function bunScriptCommand(): { cmd: string; prefix: string[] } {
  if (!isCompiled()) return { cmd: "bun", prefix: [] };
  if (Bun.which("bun")) return { cmd: "bun", prefix: [] };
  return { cmd: process.execPath, prefix: ["run-script"] };
}

/** The PWA shipped next to a compiled binary: `<exeDir>/pwa`. */
export function shippedPwaDir(): string {
  return join(executableDir(), "pwa");
}
