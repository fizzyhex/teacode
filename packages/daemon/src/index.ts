import { SessionEngine } from "./engine/session-engine.ts";
import { DaemonRpcServer } from "./server/rpc-server.ts";

export { SessionEngine } from "./engine/session-engine.ts";
export { DaemonRpcServer } from "./server/rpc-server.ts";
export { SessionStore } from "./storage/session-store.ts";
export { ModelRegistry } from "./models/registry.ts";
export { ShellManager } from "./tools/shell.ts";

if (import.meta.main) {
  const engine = new SessionEngine();
  const models = await engine.registry.detect();
  const server = new DaemonRpcServer(engine);
  const { url } = server.start();

  console.log(`[teacode-daemon] listening on ${url}`);
  console.log(`[teacode-daemon] owner token: ${server.access.ownerTokenPath}`);
  console.log(
    `[teacode-daemon] detected ${models.length} model(s): ${
      models.slice(0, 6).map((m) => `${m.agentAlias}:${m.provider}/${m.id}`).join(", ") || "none"
    }`,
  );

  const shutdown = async () => {
    console.log("\n[teacode-daemon] shutting down...");
    await server.stop();
    await engine.shutdown();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
