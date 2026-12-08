import { SessionEngine } from "./engine/session-engine.ts";
import { DaemonRpcServer } from "./server/rpc-server.ts";
import { runSubcommand } from "./subcommands.ts";
import { readSettings } from "./storage/settings.ts";
import { teacodeHome } from "./models/native/common.ts";
import { BUILD_COMMIT } from "./mesh/device-identity.ts";

export { SessionEngine } from "./engine/session-engine.ts";
export { DaemonRpcServer } from "./server/rpc-server.ts";
export { SessionStore } from "./storage/session-store.ts";
export { ModelRegistry } from "./models/registry.ts";
export { ShellManager } from "./tools/shell.ts";

async function runDaemon(): Promise<void> {
  const engine = new SessionEngine();
  const models = await engine.registry.detect();
  const server = new DaemonRpcServer(engine);
  const { url } = server.start();

  console.log(`[teacode-daemon] listening on ${url}${BUILD_COMMIT ? ` (build ${BUILD_COMMIT})` : ""}`);
  console.log(`[teacode-daemon] owner token: ${server.access.ownerTokenPath}`);
  console.log(
    `[teacode-daemon] detected ${models.length} model(s): ${
      models.slice(0, 6).map((m) => `${m.agentAlias}:${m.provider}/${m.id}`).join(", ") || "none"
    }`,
  );

  // "Available to my devices": serve on the tailnet from startup (set by the SSH installer).
  if (readSettings(teacodeHome()).availableToDevices) {
    server.remote
      .serveStart()
      .then((status) => console.log(`[teacode-daemon] served on the tailnet: ${status.serve.active ? status.serve.url : "no"}`))
      .catch((err) => console.error(`[teacode-daemon] couldn't serve on the tailnet: ${err instanceof Error ? err.message : err}`));
  }

  const shutdown = async () => {
    console.log("\n[teacode-daemon] shutting down...");
    await server.stop();
    await engine.shutdown();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (import.meta.main) {
  // `teacode-daemon <subcommand> …` (the compiled binary is its own helper tools too).
  if (!(await runSubcommand(process.argv))) await runDaemon();
}
