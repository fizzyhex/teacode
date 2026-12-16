// Codex wrapped in srt, for real. Opt-in: TEACODE_SRT_LIVE=1 on a machine
// with srt installed and Codex signed in (ChatGPT), from a desktop session.
// One short turn ("reply with the word ok") on the user's own Codex login,
// then a look from inside the same sandbox: the user's ~/.codex/auth.json
// can't be read, and the sandbox's own Codex folder holds no real sign-in.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { SessionEngine } from "../engine/session-engine.ts";
import { CodexAppServerAdapter } from "../models/native/codex.ts";
import { NativeSessionBindings } from "../models/native/common.ts";
import { PermissionBroker } from "../models/native/permissions.ts";
import type { StreamChunk } from "../models/types.ts";
import { PROVIDER_CATALOG } from "../providers/catalog.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import type { NetworkAsk } from "../sandbox/types.ts";
import { codexAuthFile } from "../sandbox/vendor-credentials.ts";
import { SessionStore } from "../storage/session-store.ts";
import { allowVendorStub } from "../vendor-guard.ts";

const live = process.env.TEACODE_SRT_LIVE === "1";

describe.skipIf(!live)("Codex in srt (live)", () => {
  const root = mkdtempSync(join(tmpdir(), "teacode-srt-codex-"));
  const store = new SessionStore(
    { chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") },
    { sessionsRoot: () => join(root, "sessions") },
  );
  const asks: NetworkAsk[] = [];
  const engine = new SessionEngine({ store, sandbox: { python: null, tools: null, dbPath: join(root, "home", "sandbox.db"), home: join(root, "home") } });
  engine.sandbox.setNetworkAsker(async (ask) => {
    asks.push(ask);
    return "deny";
  });
  let server: DaemonRpcServer | null = null;
  let sessionId: string | null = null;

  afterAll(async () => {
    // Its sandbox folder and kept write grants go with it, pass or fail.
    if (sessionId) await engine.deleteSession(sessionId).catch(() => {});
    await server?.stop();
    await engine.shutdown();
    rmSync(root, { recursive: true, force: true });
  });

  test(
    "a turn runs inside the sandbox signed in with sentinels; the real sign-in stays outside",
    async () => {
      const codex = Bun.which("codex");
      expect(codex).toBeTruthy();
      allowVendorStub(codex!);
      server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1" });
      server.start();

      const s = await engine.createSession({ cwd: "~" });
      sessionId = s.id;
      await engine.sandbox.setSandboxed(s.id, true);
      const cwd = (await store.loadMeta(s.id))!.cwd!;

      // The staged copy the sandbox runs is a vendor binary too.
      const first = await engine.vendorSandboxes.codexLaunch(s.id, codex!);
      if (!first?.ok) throw new Error(`launch: ${first ? first.reason : "not sandboxed"}`);
      allowVendorStub(first.launch.binaryPath);
      first.launch.endTurn();
      first.launch.release();

      const spec = PROVIDER_CATALOG.find((p) => p.protocol === "codex-app-server")!;
      const adapter = new CodexAppServerAdapter(spec, { binaryFor: () => codex! }, new PermissionBroker(), new NativeSessionBindings(join(root, "bindings.json")));
      adapter.setSandbox(engine.vendorSandboxes);
      const bound = (server as unknown as { bound: { hostname: string; port: number } }).bound;
      adapter.setDaemonHttpUrl(`http://127.0.0.1:${bound.port}`, engine.agentTokens.issue(s.id, { sandboxed: true }));
      const model: ModelInfo = {
        id: "default",
        provider: spec.id,
        transport: "codex-app-server",
        displayName: "Codex",
        agentAlias: spec.agentAlias,
        contextWindow: 272_000,
        supportsReasoning: false,
        defaultReasoning: "none",
        supportsPromptCache: true,
      };
      const started = Date.now();
      const chunks: StreamChunk[] = [];
      for await (const chunk of adapter.stream({
        sessionKey: s.id,
        sessionId: s.id,
        model,
        systemPrompt: "",
        messages: [{ role: "user", content: "Reply with the word ok and nothing else. Use no tools." }],
        tools: [],
        reasoning: "none",
        cwd,
      })) {
        chunks.push(chunk);
      }
      const text = chunks.map((c) => (c.type === "text_delta" ? c.delta : "")).join("");
      const errors = chunks.filter((c) => c.type === "error");
      console.log(`[srt codex live] ${Date.now() - started} ms; reply: ${JSON.stringify(text)}; errors: ${JSON.stringify(errors)}`);
      console.log(`[srt codex live] network asks: ${JSON.stringify(asks.map((a) => `${a.host}:${a.port}`))}`);
      expect(errors).toEqual([]);
      expect(text.toLowerCase()).toContain("ok");

      // From inside the same sandbox (the vendor host Codex ran in).
      const probe = await engine.vendorSandboxes.codexLaunch(s.id, codex!);
      if (!probe?.ok) throw new Error("probe launch failed");
      const userAuth = codexAuthFile().replace(/\\/g, "/");
      const home = probe.launch.codexHome.replace(/\\/g, "/");
      const shell = engine.sandbox.liveHost(s.id)!.policy.shell;
      const proc = probe.launch.spawn(
        [
          shell,
          "-c",
          [
            "echo user=$(whoami)",
            `cat '${userAuth}' >/dev/null 2>&1 && echo userauth=READ || echo userauth=DENIED`,
            `echo codexhome=$CODEX_HOME`,
            `ls -a '${home}'`,
            `if [ -f '${home}/auth.json' ]; then echo ---sandbox-auth---; cat '${home}/auth.json'; echo; else echo sandbox-auth=NONE; fi`,
            "echo ---env---; env",
          ].join("; "),
        ],
        { env: probe.launch.env },
      );
      proc.stdin.end();
      const out = await new Response(proc.stdout).text();
      const err = await new Response(proc.stderr).text();
      await proc.exited;
      probe.launch.endTurn();
      // Codex's own files are closed once it has gone (Windows won't read them open).
      adapter.shutdown();
      await Bun.sleep(3000);
      console.log(`[srt codex live] inside the sandbox:\n${out.slice(0, out.indexOf("---env---"))}${err ? `stderr: ${err}` : ""}`);
      expect(out).toContain("userauth=DENIED");
      expect(out).toContain(`codexhome=${probe.launch.codexHome}`);

      // None of the real sign-in in the sandbox's environment or in any file of the session's.
      // (The ChatGPT account id is there by design: Codex matches it against the backend's workspace list. It is no credential.)
      const real = JSON.parse(readFileSync(codexAuthFile(), "utf8")) as { tokens?: Record<string, string> };
      const secrets = [real.tokens?.access_token, real.tokens?.refresh_token, real.tokens?.id_token].filter((v): v is string => Boolean(v));
      expect(secrets.length).toBeGreaterThan(0);
      for (const secret of secrets) expect(out.includes(secret)).toBe(false);
      const sbxDir = join(probe.launch.codexHome, "..");
      const leaks: string[] = [];
      const walk = (dir: string) => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          const p = join(dir, e.name);
          if (e.isDirectory()) walk(p);
          else {
            let bytes: Buffer;
            try {
              bytes = readFileSync(p);
            } catch (e) {
              leaks.push(`${p} (unreadable: ${e instanceof Error ? e.message : String(e)})`);
              continue;
            }
            if (secrets.some((x) => bytes.includes(x))) leaks.push(p);
          }
        }
      };
      walk(sbxDir);
      const sandboxAuth = join(probe.launch.codexHome, "auth.json");
      console.log(`[srt codex live] files checked under ${sbxDir}; leaks: ${JSON.stringify(leaks)}; sandbox auth.json: ${existsSync(sandboxAuth) ? "present" : "none"}`);
      probe.launch.release();
      expect(leaks).toEqual([]);
    },
    600_000,
  );
});
