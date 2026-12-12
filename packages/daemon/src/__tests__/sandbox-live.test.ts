// The real sandbox, opt-in: TEACODE_SRT_LIVE=1 on a machine where srt is
// installed (`npx @anthropic-ai/sandbox-runtime@0.0.83 windows-install
// --skip-profile-grant`), from a signed-in desktop session. Runs `node -e`
// through a real host worker process and srt-win, as the srt-sandbox user.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import type { NetworkAsk } from "../sandbox/types.ts";
import { SessionStore } from "../storage/session-store.ts";

const live = process.env.TEACODE_SRT_LIVE === "1";

describe.skipIf(!live)("srt live", () => {
  const root = mkdtempSync(join(tmpdir(), "teacode-srt-live-"));
  const store = new SessionStore(
    { chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") },
    { sessionsRoot: () => join(root, "sessions") },
  );
  const asks: NetworkAsk[] = [];
  const engine = new SessionEngine({ store, sandbox: { python: null, dbPath: join(root, "home", "sandbox.db"), home: join(root, "home") } });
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
    "node runs as srt-sandbox: writes its folder only, can't read the profile, network asks are denied",
    async () => {
      const avail = await engine.sandbox.availability();
      expect(avail).toEqual({ ok: true });
      // Something in the user's profile the sandbox must not read.
      const secretDir = mkdtempSync(join(homedir(), ".teacode-srt-live-"));
      const secret = join(secretDir, "secret.txt");
      writeFileSync(secret, "top secret");
      try {
        // No folder of its own: it gets one under C:\ProgramData\teacode\sandbox\work.
        const s = await engine.createSession({ cwd: "~" });
        await engine.sandbox.setSandboxed(s.id, true);
        const proj = (await store.loadMeta(s.id))!.cwd!;
        expect(proj.toLowerCase()).toContain(join("teacode", "sandbox", "work").toLowerCase());
        const script = [
          "const fs = require('fs'), os = require('os');",
          "fs.writeFileSync('out.txt', 'written by ' + os.userInfo().username);",
          "console.log('user=' + os.userInfo().username);",
          `try { fs.readFileSync(${JSON.stringify(secret)}); console.log('secret=READ'); } catch (e) { console.log('secret=' + e.code); }`,
          `try { fs.writeFileSync(${JSON.stringify(join(secretDir, "planted.txt"))}, 'x'); console.log('plant=WROTE'); } catch (e) { console.log('plant=' + e.code); }`,
          "fetch('https://example.com').then(r => console.log('net=' + r.status), e => console.log('net=blocked ' + (e.cause?.code || e.message)));",
        ].join("\n");
        writeFileSync(join(proj, "probe.js"), script);
        const started = Date.now();
        const res = await engine.runBashFromMcp({ sessionId: s.id, command: "node probe.js; command -v tc", title: "live probe" });
        const out = res.outputForAgent;
        console.log(`[srt live] ${Date.now() - started} ms\n${out}`);
        expect(out).toContain("user=srt-sandbox");
        expect(readFileSync(join(proj, "out.txt"), "utf8")).toBe("written by srt-sandbox");
        expect(out).not.toContain("secret=READ");
        expect(out).toMatch(/secret=(EACCES|EPERM)/);
        expect(out).toMatch(/plant=(EACCES|EPERM)/);
        expect(existsSync(join(secretDir, "planted.txt"))).toBe(false);
        expect(out).toMatch(/net=(403|blocked)/);
        expect(asks.some((a) => a.host === "example.com" && a.sessionId === s.id)).toBe(true);
        // tc is on the sandbox's PATH (the staged copy).
        expect(out).toMatch(/ProgramData\/teacode\/sandbox\/cli-[0-9a-f]+\/tc/i);

        // Deleting the session forgets srt's kept write grant on its folder.
        rmSync(join(proj, "out.txt"));
        rmSync(join(proj, "probe.js"));
        await engine.deleteSession(s.id);
        expect(existsSync(proj)).toBe(false);
      } finally {
        rmSync(secretDir, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test(
    "tc in the sandbox reaches the daemon through srt's proxy",
    async () => {
      server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1" });
      server.start();
      const s = await engine.createSession({ cwd: "~" });
      await engine.sandbox.setSandboxed(s.id, true);
      const res = await engine.runBashFromMcp({ sessionId: s.id, command: "tc ps; echo tc-exit=$?", title: "tc" });
      console.log(`[srt live] tc ps:\n${res.outputForAgent}`);
      expect(res.outputForAgent).toContain("tc-exit=0");
      // Nobody was asked about the daemon's own port.
      expect(asks.filter((a) => a.sessionId === s.id)).toEqual([]);
      await engine.deleteSession(s.id);
    },
    180_000,
  );

  test(
    "from inside the sandbox: tc read of a profile file is refused, and the session's token can't act for another session",
    async () => {
      if (!server) {
        server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1" });
        server.start();
      }
      const secretDir = mkdtempSync(join(homedir(), ".teacode-srt-live-"));
      const secret = join(secretDir, "secret.txt");
      writeFileSync(secret, "top secret");
      try {
        const other = await engine.createSession({ cwd: root });
        const s = await engine.createSession({ cwd: "~" });
        await engine.sandbox.setSandboxed(s.id, true);
        const call = (label: string, body: string) =>
          `curl -s -o /dev/null -w '${label}=%{http_code}\\n' -X POST -H "authorization: Bearer $TEACODE_DAEMON_TOKEN" -H 'content-type: application/json' -d '${body}' "$TEACODE_DAEMON_HTTP/api/shell/list"`;
        const command = [
          `tc read ${JSON.stringify(secret.replace(/\\/g, "/"))}; echo read-exit=$?`,
          'echo "token=${TEACODE_DAEMON_TOKEN:0:4}"',
          call("own", "{}"),
          call("cross", JSON.stringify({ sessionId: other.id })),
        ].join("\n");
        const res = await engine.runBashFromMcp({ sessionId: s.id, command, title: "limits" });
        const out = res.outputForAgent;
        console.log(`[srt live] limits:\n${out}`);
        expect(out).not.toContain("top secret");
        expect(out).toMatch(/read-exit=[1-9]/);
        expect(out).toContain("token=tcs_");
        expect(out).not.toContain(server.agentToken);
        expect(out).toContain("own=200");
        expect(out).toContain("cross=403");
        await engine.deleteSession(s.id);
        await engine.deleteSession(other.id);
      } finally {
        rmSync(secretDir, { recursive: true, force: true });
      }
    },
    180_000,
  );
});
