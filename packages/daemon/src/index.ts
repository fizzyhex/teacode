// Every `tc` command, MCP server and worker starts from this file too (runSubcommand): it loads
// only what it runs, so an agent's `tc read` doesn't wait for the engine and the server to load.

async function runDaemon(): Promise<void> {
  const [{ SessionEngine }, { DaemonRpcServer }, { readSettings }, { teacodeHome }, { BUILD_COMMIT }] = await Promise.all([
    import("./engine/session-engine.ts"),
    import("./server/rpc-server.ts"),
    import("./storage/settings.ts"),
    import("./models/native/common.ts"),
    import("./mesh/device-identity.ts"),
  ]);
  const engine = new SessionEngine();
  const server = new DaemonRpcServer(engine);
  // Serve first: finding models asks every vendor CLI and takes seconds. Clients get them as
  // they're found (`models.updated`), and a message sent meanwhile waits for them (registry.detect).
  const { url } = server.start();

  console.log(`[teacode-daemon] listening on ${url}${BUILD_COMMIT ? ` (build ${BUILD_COMMIT})` : ""}`);
  console.log(`[teacode-daemon] owner token: ${server.access.ownerTokenPath}`);
  void engine.registry.detect().then(
    (models) =>
      console.log(
        `[teacode-daemon] detected ${models.length} model(s): ${
          models.slice(0, 6).map((m) => `${m.agentAlias}:${m.provider}/${m.id}`).join(", ") || "none"
        }`,
      ),
    (err: unknown) => console.error(`[teacode-daemon] model detection failed: ${err instanceof Error ? err.message : err}`),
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
  // No arguments: the daemon. Anything else may be a subcommand.
  const handled = process.argv.length > 2 && (await (await import("./subcommands.ts")).runSubcommand(process.argv));
  if (!handled) await runDaemon();
}
