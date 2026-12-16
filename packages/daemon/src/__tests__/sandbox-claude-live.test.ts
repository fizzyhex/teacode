// Claude Code wrapped in srt, for real. Opt-in: TEACODE_SRT_LIVE=1 on a
// machine with srt installed and Claude Code signed in, from a desktop
// session. One short turn ("reply with the word ok") on the user's own Claude
// login, then a look from inside the same sandbox: the sign-in file can't be
// read and the environment holds only srt's sentinel.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { SessionEngine } from "../engine/session-engine.ts";
import { ClaudeCodeAdapter } from "../models/native/claude-code.ts";
import { NativeSessionBindings } from "../models/native/common.ts";
import { PermissionBroker } from "../models/native/permissions.ts";
import type { StreamChunk } from "../models/types.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { claudeCredentialsFile } from "../sandbox/vendor-credentials.ts";
import type { NetworkAsk } from "../sandbox/types.ts";
import { SessionStore } from "../storage/session-store.ts";
import { allowVendorStub } from "../vendor-guard.ts";
import { PROVIDER_CATALOG } from "../providers/catalog.ts";

const live = process.env.TEACODE_SRT_LIVE === "1";

describe.skipIf(!live)("Claude Code in srt (live)", () => {
  const root = mkdtempSync(join(tmpdir(), "teacode-srt-claude-"));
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

  afterAll(async () => {
    await server?.stop();
    await engine.shutdown();
    rmSync(root, { recursive: true, force: true });
  });

  test(
    "a turn runs inside the sandbox with a sentinel credential; the real one stays outside",
    async () => {
      const claude = Bun.which("claude");
      expect(claude).toBeTruthy();
      allowVendorStub(claude!);
      server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1" });
      server.start();

      const s = await engine.createSession({ cwd: "~" });
      await engine.sandbox.setSandboxed(s.id, true);
      const cwd = (await store.loadMeta(s.id))!.cwd!;

      // The staged copy the sandbox runs is a vendor binary too.
      const first = await engine.vendorSandboxes.claudeLaunch(s.id, claude!);
      if (!first?.ok) throw new Error(`launch: ${first ? first.reason : "not sandboxed"}`);
      allowVendorStub(first.launch.binaryPath);
      first.launch.release();

      const spec = PROVIDER_CATALOG.find((p) => p.protocol === "claude-code")!;
      const adapter = new ClaudeCodeAdapter(spec, { binaryFor: () => claude! }, new PermissionBroker(), new NativeSessionBindings(join(root, "bindings.json")));
      adapter.setSandbox(engine.vendorSandboxes);
      const bound = (server as unknown as { bound: { hostname: string; port: number } }).bound;
      adapter.setDaemonHttpUrl(`http://127.0.0.1:${bound.port}`, engine.agentTokens.issue(s.id, { sandboxed: true }));
      const model: ModelInfo = {
        id: "default",
        provider: spec.id,
        transport: "claude-code",
        displayName: "Claude",
        agentAlias: spec.agentAlias,
        contextWindow: 200_000,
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
      console.log(`[srt claude live] ${Date.now() - started} ms; reply: ${JSON.stringify(text)}; errors: ${JSON.stringify(errors)}`);
      console.log(`[srt claude live] network asks: ${JSON.stringify(asks.map((a) => `${a.host}:${a.port}`))}`);
      expect(errors).toEqual([]);
      expect(text.toLowerCase()).toContain("ok");

      // From inside the same sandbox (the vendor host Claude ran in).
      const probe = await engine.vendorSandboxes.claudeLaunch(s.id, claude!);
      if (!probe?.ok) throw new Error("probe launch failed");
      const credFile = claudeCredentialsFile().replace(/\\/g, "/");
      const bash = probe.launch.env.CLAUDE_CODE_GIT_BASH_PATH ?? "bash";
      const proc = probe.launch.spawn(
        [
          bash,
          "-c",
          [
            "echo user=$(whoami)",
            `cat '${credFile}' >/dev/null 2>&1 && echo creds=READ || echo creds=DENIED`,
            "echo token=${CLAUDE_CODE_OAUTH_TOKEN:-${ANTHROPIC_API_KEY:-none}}",
            "echo config=$CLAUDE_CONFIG_DIR",
            "echo ---env---; env",
          ].join("; "),
        ],
        { env: probe.launch.env },
      );
      proc.stdin.end();
      const out = await new Response(proc.stdout).text();
      const err = await new Response(proc.stderr).text();
      await proc.exited;
      probe.launch.release();
      console.log(`[srt claude live] inside the sandbox:\n${out}${err ? `stderr: ${err}` : ""}`);
      expect(out).toContain("creds=DENIED");
      expect(out).toMatch(/token=fake_value_[0-9a-f-]+/);
      expect(out).toContain(`config=${probe.launch.configDir}`);
      // The real token is nowhere in the sandbox's environment.
      const real = JSON.parse(readFileSync(claudeCredentialsFile(), "utf8")).claudeAiOauth?.accessToken as string;
      const envText = out.slice(out.indexOf("---env---"));
      expect(envText).toContain("CLAUDE_CONFIG_DIR=");
      expect(envText.includes(real)).toBe(false);
      expect(out.includes(real)).toBe(false);
      // Nor in any file the sandbox can read of the session's (launch files, Claude's own config and transcript).
      const sbxDir = dirname(probe.launch.configDir);
      const leaks: string[] = [];
      const walk = (dir: string) => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          const p = join(dir, e.name);
          if (e.isDirectory()) walk(p);
          else if (readFileSync(p).includes(real)) leaks.push(p);
        }
      };
      walk(sbxDir);
      console.log(`[srt claude live] files checked under ${sbxDir}; leaks: ${JSON.stringify(leaks)}`);
      expect(leaks).toEqual([]);
      adapter.shutdown();
      await engine.deleteSession(s.id);
    },
    300_000,
  );
});
