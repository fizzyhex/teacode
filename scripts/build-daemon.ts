#!/usr/bin/env bun
/**
 * `bun run build:daemon [--target <bun-target>] [--out <dir>] [--no-pwa]`
 *
 * Compiles the daemon into one self-sufficient binary with `bun build --compile`
 * and ships the built PWA next to it:
 *
 *   dist/daemon/<target>/teacode-daemon[.exe]
 *   dist/daemon/<target>/pwa/…
 *
 * Targets: bun-windows-x64, bun-linux-x64, bun-linux-arm64, bun-darwin-arm64,
 * bun-darwin-x64. Default: this machine's.
 */
import { buildDaemonBinary, DAEMON_TARGETS, hostDaemonTarget, type DaemonTarget } from "../packages/daemon/src/mesh/daemon-build.ts";

function flag(name: string): string | undefined {
  const args = process.argv.slice(2);
  const i = args.indexOf(name);
  if (i >= 0) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq?.slice(name.length + 1);
}

const target = (flag("--target") ?? hostDaemonTarget()) as DaemonTarget;
if (!DAEMON_TARGETS.includes(target)) {
  console.error(`Unknown --target ${target}. One of: ${DAEMON_TARGETS.join(", ")}`);
  process.exit(2);
}

const started = Date.now();
const result = await buildDaemonBinary({
  target,
  outDir: flag("--out"),
  pwa: !process.argv.includes("--no-pwa"),
  log: (line) => console.log(line),
});
console.log(`[build-daemon] ${result.binary} (${(Date.now() - started) / 1000}s)`);
