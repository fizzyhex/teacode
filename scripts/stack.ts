import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildPwa } from "../packages/pwa/build.ts";
import { runDeployCli } from "./deploy.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const STATE_DIR = path.join(REPO_ROOT, ".teacode-stack");
const STATE_FILE = path.join(STATE_DIR, "state.json");
const DAEMON_LOG = path.join(STATE_DIR, "daemon.log");
const UI_LOG = path.join(STATE_DIR, "ui.log");
const DAEMON_ENTRY = path.join(REPO_ROOT, "packages", "daemon", "src", "index.ts");
const PWA_DIST = path.join(REPO_ROOT, "packages", "pwa", "dist");

const IS_WINDOWS = process.platform === "win32";
const UI_BIN_NAME = IS_WINDOWS ? "teacode-ui.exe" : "teacode-ui";

interface StackState {
  daemonPid?: number;
  uiPid?: number;
  release: boolean;
  host: string;
  port: number;
  startedAt: string;
}

function uiBinaryPath(release: boolean): string {
  // Cargo builds into CARGO_TARGET_DIR when it is set (relative to the repo, as cargo reads it).
  const targetDir = process.env.CARGO_TARGET_DIR ? path.resolve(REPO_ROOT, process.env.CARGO_TARGET_DIR) : path.join(REPO_ROOT, "target");
  return path.join(targetDir, release ? "release" : "debug", UI_BIN_NAME);
}

function hostAndPort(): { host: string; port: number; healthUrl: string; wsUrl: string } {
  const host = process.env.TEACODE_HOST?.trim() || "127.0.0.1";
  const port = Number(process.env.TEACODE_PORT ?? 4789) || 4789;
  const connectHost = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "[::1]" : host;
  return {
    host,
    port,
    healthUrl: `http://${connectHost}:${port}/health`,
    wsUrl: `ws://${connectHost}:${port}`,
  };
}

function readState(): StackState | null {
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8")) as StackState;
  } catch {
    return null;
  }
}

function writeState(state: StackState): void {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function clearState(): void {
  try {
    rmSync(STATE_FILE, { force: true });
  } catch {
    // ignore
  }
}

function isPidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPidTree(pid: number): boolean {
  if (!isPidAlive(pid)) return false;
  if (IS_WINDOWS) {
    const res = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    return res.status === 0;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return false;
    }
  }
  return true;
}

/** Find any unmanaged teacode-ui or daemon processes so `stop` is always thorough. */
function findUnmanagedPids(exclude: Set<number>): { ui: number[]; daemon: number[] } {
  const ui: number[] = [];
  const daemon: number[] = [];

  if (IS_WINDOWS) {
    const ps = [
      `$ui = @(Get-Process -Name 'teacode-ui' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)`,
      `$d = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.Name -like 'bun*' -and $_.CommandLine -like '*packages*daemon*index.ts*' } | Select-Object -ExpandProperty ProcessId)`,
      `@{ ui = $ui; daemon = $d } | ConvertTo-Json -Compress`,
    ].join("; ");
    const res = spawnSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8" });
    if (res.status === 0 && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout.trim()) as { ui?: number | number[]; daemon?: number | number[] };
        const toList = (v: number | number[] | undefined) =>
          Array.isArray(v) ? v : typeof v === "number" ? [v] : [];
        for (const p of toList(parsed.ui)) if (!exclude.has(p)) ui.push(p);
        for (const p of toList(parsed.daemon)) if (!exclude.has(p)) daemon.push(p);
      } catch {
        // ignore parse errors
      }
    }
    return { ui, daemon };
  }

  const pgrep = (pattern: string): number[] => {
    const res = spawnSync("pgrep", ["-f", pattern], { encoding: "utf8" });
    if (res.status !== 0) return [];
    return res.stdout
      .split(/\s+/)
      .map((s) => Number(s))
      .filter((n) => Number.isInteger(n) && n > 0 && !exclude.has(n));
  };

  ui.push(...pgrep("target/(debug|release)/teacode-ui"));
  daemon.push(...pgrep("packages/daemon/src/index\\.ts"));
  return { ui, daemon };
}

async function waitForHealth(healthUrl: string, daemonPid: number, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(daemonPid)) {
      throw new Error(`Daemon (PID ${daemonPid}) exited before becoming healthy. Check ${DAEMON_LOG}`);
    }
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // keep waiting
    }
    await Bun.sleep(200);
  }
  throw new Error(`Timed out waiting for daemon at ${healthUrl}. Check ${DAEMON_LOG}`);
}

async function runBuild(opts: { release: boolean; pwaOnly?: boolean; uiOnly?: boolean }): Promise<void> {
  if (!opts.uiOnly) {
    console.log("[stack] Building PWA...");
    const out = await buildPwa();
    console.log(`[stack] PWA built -> ${out}`);
  }

  if (!opts.pwaOnly) {
    const cargoArgs = ["build", "-p", "teacode-ui", ...(opts.release ? ["--release"] : [])];
    console.log(`[stack] Building teacode-ui (${opts.release ? "release" : "debug"})...`);
    const res = spawnSync("cargo", cargoArgs, { cwd: REPO_ROOT, stdio: "inherit" });
    if (res.status !== 0) {
      throw new Error(`cargo ${cargoArgs.join(" ")} failed with exit code ${res.status ?? 1}`);
    }
    console.log(`[stack] UI built -> ${uiBinaryPath(opts.release)}`);
  }
}

async function runStop(): Promise<void> {
  const state = readState();
  const stopped: string[] = [];
  const handled = new Set<number>([process.pid, process.ppid]);

  if (state?.uiPid) {
    handled.add(state.uiPid);
    if (killPidTree(state.uiPid)) stopped.push(`ui (PID ${state.uiPid})`);
  }
  if (state?.daemonPid) {
    handled.add(state.daemonPid);
    if (killPidTree(state.daemonPid)) stopped.push(`daemon (PID ${state.daemonPid})`);
  }

  const unmanaged = findUnmanagedPids(handled);
  for (const pid of unmanaged.ui) {
    if (killPidTree(pid)) stopped.push(`ui (PID ${pid})`);
  }
  for (const pid of unmanaged.daemon) {
    if (killPidTree(pid)) stopped.push(`daemon (PID ${pid})`);
  }

  clearState();
  if (stopped.length > 0) {
    console.log(`[stack] Stopped: ${stopped.join(", ")}`);
  } else {
    console.log("[stack] Nothing was running.");
  }
}

async function runStart(opts: { release: boolean; noBuild: boolean; foreground: boolean }): Promise<void> {
  // Ensure clean slate before starting.
  const existing = readState();
  if (existing && (isPidAlive(existing.daemonPid) || isPidAlive(existing.uiPid))) {
    console.log("[stack] Existing stack processes detected; stopping them first...");
    await runStop();
  }

  if (!opts.noBuild) {
    await runBuild({ release: opts.release });
  }

  const uiBin = uiBinaryPath(opts.release);
  if (!existsSync(uiBin)) {
    throw new Error(
      `UI binary not found at ${uiBin}. Run without --no-build or run \`bun run stack build${opts.release ? " --release" : ""}\` first.`,
    );
  }

  mkdirSync(STATE_DIR, { recursive: true });
  const { host, port, healthUrl, wsUrl } = hostAndPort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TEACODE_HOST: host,
    TEACODE_PORT: String(port),
    TEACODE_PWA_DIR: PWA_DIST,
    TEACODE_URL: process.env.TEACODE_URL || wsUrl,
  };

  if (opts.foreground) {
    console.log(`[stack] Starting daemon on ${wsUrl} (foreground)...`);
    const daemon = spawn("bun", ["run", DAEMON_ENTRY], {
      cwd: REPO_ROOT,
      env,
      stdio: "inherit",
    });
    if (!daemon.pid) throw new Error("Failed to spawn daemon.");

    try {
      await waitForHealth(healthUrl, daemon.pid);
    } catch (err) {
      killPidTree(daemon.pid);
      throw err;
    }

    console.log(`[stack] Starting teacode-ui (${opts.release ? "release" : "debug"})...`);
    const ui = spawn(uiBin, [], { cwd: REPO_ROOT, env, stdio: "inherit" });
    writeState({
      daemonPid: daemon.pid,
      uiPid: ui.pid,
      release: opts.release,
      host,
      port,
      startedAt: new Date().toISOString(),
    });

    const shutdown = () => {
      if (ui.pid) killPidTree(ui.pid);
      if (daemon.pid) killPidTree(daemon.pid);
      clearState();
    };
    process.on("SIGINT", () => {
      shutdown();
      process.exit(0);
    });
    process.on("SIGTERM", () => {
      shutdown();
      process.exit(0);
    });

    await new Promise<void>((resolve) => {
      ui.on("exit", () => {
        if (daemon.pid) killPidTree(daemon.pid);
        clearState();
        resolve();
      });
    });
    return;
  }

  // Detached background mode: write logs to .teacode-stack/ and return immediately.
  const daemonFd = openSync(DAEMON_LOG, "w");
  const daemon = spawn("bun", ["run", DAEMON_ENTRY], {
    cwd: REPO_ROOT,
    env,
    detached: true,
    stdio: ["ignore", daemonFd, daemonFd],
  });
  closeSync(daemonFd);
  if (!daemon.pid) throw new Error("Failed to spawn daemon.");
  daemon.unref();

  try {
    await waitForHealth(healthUrl, daemon.pid);
  } catch (err) {
    killPidTree(daemon.pid);
    throw err;
  }

  const uiFd = openSync(UI_LOG, "w");
  const ui = spawn(uiBin, [], {
    cwd: REPO_ROOT,
    env,
    detached: true,
    stdio: ["ignore", uiFd, uiFd],
  });
  closeSync(uiFd);
  if (!ui.pid) {
    killPidTree(daemon.pid);
    throw new Error("Failed to spawn teacode-ui.");
  }
  ui.unref();

  writeState({
    daemonPid: daemon.pid,
    uiPid: ui.pid,
    release: opts.release,
    host,
    port,
    startedAt: new Date().toISOString(),
  });

  console.log(`[stack] Started (${opts.release ? "release" : "debug"})`);
  console.log(`  daemon: PID ${daemon.pid} (${wsUrl}) -> ${DAEMON_LOG}`);
  console.log(`  ui:     PID ${ui.pid} (${uiBin}) -> ${UI_LOG}`);
}

async function runStatus(): Promise<void> {
  const state = readState();
  const { healthUrl } = hostAndPort();
  let healthy = false;
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1000) });
    healthy = res.ok;
  } catch {
    healthy = false;
  }

  const daemonAlive = isPidAlive(state?.daemonPid);
  const uiAlive = isPidAlive(state?.uiPid);
  const unmanaged = findUnmanagedPids(
    new Set([process.pid, process.ppid, ...(state?.daemonPid ? [state.daemonPid] : []), ...(state?.uiPid ? [state.uiPid] : [])]),
  );

  console.log(`[stack] mode:   ${state ? (state.release ? "release" : "debug") : "none"}`);
  console.log(
    `[stack] daemon: ${daemonAlive ? `running (PID ${state!.daemonPid})` : "stopped"} | health (${healthUrl}): ${healthy ? "ok" : "unreachable"}${unmanaged.daemon.length ? ` | unmanaged PIDs: ${unmanaged.daemon.join(", ")}` : ""}`,
  );
  console.log(
    `[stack] ui:     ${uiAlive ? `running (PID ${state!.uiPid})` : "stopped"}${unmanaged.ui.length ? ` | unmanaged PIDs: ${unmanaged.ui.join(", ")}` : ""}`,
  );
}

function runLogs(which: "all" | "daemon" | "ui"): void {
  const show = (label: string, file: string) => {
    console.log(`--- ${label} (${file}) ---`);
    if (!existsSync(file)) {
      console.log("(no log yet)");
      return;
    }
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    console.log(lines.slice(-60).join("\n"));
  };
  if (which === "all" || which === "daemon") show("daemon", DAEMON_LOG);
  if (which === "all" || which === "ui") show("ui", UI_LOG);
}

function printHelp(): void {
  console.log(`teacode stack — build, start, and stop daemon + PWA + desktop UI

Usage:
  bun run stack <command> [options]

Commands:
  build    Build the PWA and teacode-ui binary
  start    Build (unless --no-build), start daemon, wait for /health, launch UI
  stop     Stop running daemon and teacode-ui processes
  restart  Stop, rebuild, and start again
  status   Show daemon/UI process status and /health reachability
  logs     Print recent daemon and UI log output
  deploy <ssh-alias>
           Build the compiled daemon, PWA and release teacode-ui, copy them to a
           Windows machine running teacode, restart it there (daemon via its
           scheduled task, UI in the signed-in desktop session) and check /health

Options:
  --release, -r     Build/run teacode-ui in Cargo release mode
  --no-build        Skip building PWA and UI on start/restart
  --foreground, -f  Keep daemon and UI attached to this terminal (Ctrl+C stops both)
  --pwa-only        (build) Only build the PWA
  --ui-only         (build) Only build teacode-ui
  --daemon / --ui   (logs) Show only one log
  --no-build        (deploy) Deploy what was last built for that alias
  --no-ui           (deploy) Daemon and PWA only
  --shot <png>      (deploy) Capture the remote UI with an in-app automation run`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args.find((a) => !a.startsWith("-")) ?? "help";
  const flags = new Set(args.filter((a) => a.startsWith("-")));

  const release = flags.has("--release") || flags.has("-r");
  const noBuild = flags.has("--no-build");
  const foreground = flags.has("--foreground") || flags.has("-f");

  switch (cmd) {
    case "build":
      await runBuild({
        release,
        pwaOnly: flags.has("--pwa-only"),
        uiOnly: flags.has("--ui-only"),
      });
      break;
    case "start":
      await runStart({ release, noBuild, foreground });
      break;
    case "stop":
      await runStop();
      break;
    case "restart":
      await runStop();
      await runStart({ release, noBuild, foreground });
      break;
    case "status":
      await runStatus();
      break;
    case "deploy":
      await runDeployCli(args.slice(args.indexOf("deploy") + 1));
      break;
    case "logs":
      runLogs(flags.has("--daemon") ? "daemon" : flags.has("--ui") ? "ui" : "all");
      break;
    case "help":
    default:
      printHelp();
      if (cmd !== "help" && !flags.has("--help") && !flags.has("-h")) {
        process.exit(1);
      }
      break;
  }
}

main().catch((err) => {
  console.error(`[stack] Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
