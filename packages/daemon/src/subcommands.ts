import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SAFE_ID_RE } from "@teacode/protocol";
import { BUILD_COMMIT, DAEMON_VERSION, daemonIdentity, loadDeviceIdentity } from "./mesh/device-identity.ts";
import { teacodeHome } from "./models/native/common.ts";

/**
 * `teacode-daemon <subcommand>`: what the compiled binary runs instead of
 * `bun run <file>.ts`, plus the few commands the SSH installer runs on a
 * machine it set up. Every one also works from source
 * (`bun run packages/daemon/src/index.ts <subcommand>`).
 *
 *   --version                      print the daemon version
 *   mcp-bash                       the stdio MCP server agents get (tools/mcp-bash-server.ts)
 *   tc <args…>                     the `tc` CLI (tools/teacode-cli.ts)
 *   run-script <file> <args…>      run a .ts/.js script (no bun on this machine)
 *   sandbox install|status|uninstall [--json]
 *                                  the optional sandbox (sandbox-runtime) for Discord friends
 *   sandbox-worker                 a sandboxed session's host process (sandbox/worker-main.ts)
 *   voice-worker                   Discord voice calls' audio process (discord/voice/worker/main.ts)
 *   mint-device --name <n>         add an owner device (kind "daemon"); prints JSON
 *                                  { token, deviceId, identity }
 *   available-to-devices on|off    keep the daemon served on the tailnet from startup
 *   serve-url                      print the tailnet URL this daemon is served at (exit 1 if none)
 *   update <version>               download that release's setup and open it (the update tip)
 *   finetune export [--model <provider/id>] [--out <file>] [--thinking] [--no-tool-steps]
 *                                  Fine Tune's accepted pairs as TRL DPO JSONL (finetune/export.ts)
 */
export const SUBCOMMANDS = [
  "--version",
  "mcp-bash",
  "tc",
  "run-script",
  "sandbox-worker",
  "voice-worker",
  "sandbox",
  "mint-device",
  "available-to-devices",
  "serve-url",
  "update",
  "finetune",
] as const;

export const SUBCOMMAND_HELP = `teacode-daemon [subcommand]

With no subcommand, runs the daemon (TEACODE_PORT, TEACODE_HOME, TEACODE_PWA_DIR).

  --version                      print the daemon version
  mcp-bash                       run teacode's stdio MCP server
  tc <args...>                   run the tc CLI
  run-script <file> [args...]    run a .ts/.js script
  sandbox install|status|uninstall [--json]
                                 set up, check or remove the sandbox for Discord friends
  sandbox-worker                 host a sandboxed session (started by the daemon)
  voice-worker                   run Discord voice calls' audio (started by the daemon)
  mint-device --name <name>      add an owner device for linking; prints {token, deviceId, identity}
  available-to-devices on|off    serve on the tailnet from startup
  serve-url                      print the tailnet URL this daemon is served at
  update <version>               download that teacode release and open its installer
  finetune export [--model <provider/id>] [--out <file>] [--thinking] [--no-tool-steps]
                                 write Fine Tune's accepted pairs as TRL DPO JSONL (stdout without --out)`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/**
 * Runs the subcommand in `argv` (`process.argv` shape: runtime, entry, args…).
 * Returns false when there is none and the daemon itself should start.
 */
export async function runSubcommand(argv: string[]): Promise<boolean> {
  const sub = argv[2];
  const rest = argv.slice(3);
  switch (sub) {
    case "--version":
    case "-v":
      console.log(BUILD_COMMIT ? `${DAEMON_VERSION} (${BUILD_COMMIT})` : DAEMON_VERSION);
      return true;
    case "--help":
    case "-h":
      console.log(SUBCOMMAND_HELP);
      return true;
    case "mcp-bash":
      // The server reads stdin until it closes.
      argv.splice(2, 1);
      await import("./tools/mcp-bash-server.ts");
      return true;
    case "update": {
      const { runUpdate } = await import("./tips/update-check.ts");
      process.exitCode = await runUpdate(rest[0]);
      return true;
    }
    case "tc":
      // teacode-cli reads `process.argv.slice(2)` as its own arguments.
      argv.splice(2, 1);
      await import("./tools/teacode-cli.ts");
      return true;
    case "sandbox": {
      const { runSandboxCommand } = await import("./sandbox/install.ts");
      process.exitCode = await runSandboxCommand(rest);
      return true;
    }
    case "voice-worker": {
      const { runVoiceWorker } = await import("./discord/voice/worker/main.ts");
      await runVoiceWorker();
      return true;
    }
    case "sandbox-worker": {
      const { runSandboxWorker } = await import("./sandbox/worker-main.ts");
      await runSandboxWorker();
      return true;
    }
    case "run-script": {
      const file = rest[0];
      if (!file) {
        console.error("usage: teacode-daemon run-script <file> [args...]");
        process.exit(2);
      }
      // The script sees `process.argv` as if run with `bun <file> args…`.
      argv.splice(1, 2);
      argv[1] = resolve(file);
      await import(pathToFileURL(argv[1]).href);
      return true;
    }
    case "mint-device": {
      const name = (flag(rest, "--name") ?? "linked device").trim().slice(0, 64) || "linked device";
      const home = teacodeHome();
      const { AccessStore } = await import("./auth/access-store.ts");
      const access = new AccessStore(home);
      // A re-install for the same device replaces its earlier record rather than adding one.
      const peerId = flag(rest, "--peer-id")?.trim();
      const { device, token } = access.addDevice(name, "daemon");
      if (peerId && SAFE_ID_RE.test(peerId)) {
        for (const old of access.claimPeerDevice(device.id, peerId, name)) access.removeDevice(old);
      }
      const identity = daemonIdentity(loadDeviceIdentity(home));
      console.log(JSON.stringify({ token, deviceId: device.id, identity }));
      return true;
    }
    case "available-to-devices": {
      const value = rest[0];
      if (value !== "on" && value !== "off") {
        console.error("usage: teacode-daemon available-to-devices on|off");
        process.exit(2);
      }
      const { writeSettings } = await import("./storage/settings.ts");
      writeSettings(teacodeHome(), { availableToDevices: value === "on" });
      console.log(value);
      return true;
    }
    case "serve-url": {
      const [{ RemoteStore }, { publicHost }] = await Promise.all([
        import("./remote/remote-store.ts"),
        import("./remote/remote-manager.ts"),
      ]);
      const record = new RemoteStore(teacodeHome()).read().serve;
      if (!record) {
        process.exitCode = 1;
        return true;
      }
      console.log(publicHost(record.dnsName.replace(/\.$/, ""), record.httpsPort).origin);
      return true;
    }
    case "finetune": {
      const { runFineTuneCommand } = await import("./finetune/cli.ts");
      process.exitCode = runFineTuneCommand(rest, teacodeHome());
      return true;
    }
    default:
      return false;
  }
}
