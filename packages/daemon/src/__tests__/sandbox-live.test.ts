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
    "node runs as srt-sandbox: writes its folder only, can't read the profile, network asks are denied",
    async () => {
      const avail = await engine.sandbox.availability();
      expect(avail.ok).toBe(true);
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
          'echo "token=$TEACODE_DAEMON_TOKEN"',
          call("own", "{}"),
          call("cross", JSON.stringify({ sessionId: other.id })),
        ].join("\n");
        const res = await engine.runBashFromMcp({ sessionId: s.id, command, title: "limits" });
        const out = res.outputForAgent;
        console.log(`[srt live] limits:\n${out}`);
        expect(out).not.toContain("top secret");
        expect(out).toMatch(/read-exit=[1-9]/);
        // Only a sentinel in the sandbox; srt's proxy swaps the real token in on the way to the daemon.
        expect(out).toMatch(/token=tcsentinel_[0-9a-f]{40}/);
        expect(out).not.toContain(engine.agentTokens.issue(s.id, { sandboxed: true }));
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
  test(
    "another sandboxed session can't lift a session's token or Discord capability from its command line",
    async () => {
      if (!server) {
        server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1" });
        server.start();
      }
      const CAP = `tcd_LIVEPROBE_${Date.now().toString(36)}_0123456789abcdef`;
      engine.shells.setAgentEnvProvider(() => ({ TEACODE_DISCORD_CAP: CAP }));
      try {
        const a = await engine.createSession({ cwd: "~" });
        const b = await engine.createSession({ cwd: "~" });
        await engine.sandbox.setSandboxed(a.id, true);
        await engine.sandbox.setSandboxed(b.id, true);
        const realA = engine.agentTokens.issue(a.id, { sandboxed: true });
        const realB = engine.agentTokens.issue(b.id, { sandboxed: true });
        // A: holds its sentinels for a while; says what they are.
        const holdA = engine.runBashFromMcp({
          sessionId: a.id,
          command: 'echo "a-token=$TEACODE_DAEMON_TOKEN a-cap=$TEACODE_DISCORD_CAP"; sleep 25',
          title: "hold",
          background: true,
        });
        await Bun.sleep(6000);
        // The daemon's own view (a superset of what any sandboxed process can read): every process's command line.
        const listing = Bun.spawnSync(
          ["powershell", "-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine } | Where-Object { $_ -like '*TEACODE_*' }"],
          { stdout: "pipe", stderr: "pipe" },
        ).stdout.toString();
        console.log(`[srt live] command lines naming TEACODE_ (as the user):\n${listing.replace(/tcsentinel_[0-9a-f]{40}/g, (m) => `${m.slice(0, 16)}...`).slice(0, 3000)}`);
        expect(listing).toMatch(/TEACODE_DAEMON_TOKEN=tcsentinel_[0-9a-f]{40}/);
        expect(listing).not.toContain(realA);
        expect(listing).not.toContain(CAP);
        // B, inside its own sandbox: lists command lines too, and tries A's sentinel against the daemon.
        const lineA = listing.split(/\r?\n/).find((l) => l.includes(`TEACODE_SESSION_ID=${a.id}`)) ?? "";
        const sentinelA = /TEACODE_DAEMON_TOKEN=(tcsentinel_[0-9a-f]{40})/.exec(lineA)?.[1] ?? "none";
        expect(sentinelA).not.toBe("none");
        const call = (label: string, tokenExpr: string) =>
          `curl -s -o /dev/null -w '${label}=%{http_code}\\n' -X POST -H "authorization: Bearer ${tokenExpr}" -H 'content-type: application/json' -d '{}' "$TEACODE_DAEMON_HTTP/api/shell/list"`;
        const probe = [
          "powershell.exe -NoProfile -Command \"Get-CimInstance Win32_Process | ForEach-Object { \\$_.CommandLine } | Where-Object { \\$_ -like '*TEACODE_*' }\" > lifted.txt 2>&1; echo list-exit=$?",
          "grep -o 'TEACODE_DAEMON_TOKEN=[^ \\\"]*' lifted.txt | sed 's/tcsentinel_\\(.\\{6\\}\\).*/tcsentinel_\\1.../' | sort -u | head -5",
          "grep -c 'TEACODE_SESSION_ID=' lifted.txt | sed 's/^/lines-seen=/'",
          call("b-own", "$TEACODE_DAEMON_TOKEN"),
          call("b-with-a-sentinel", sentinelA),
          'echo "b-cap=$TEACODE_DISCORD_CAP"',
        ].join("\n");
        const res = await engine.runBashFromMcp({ sessionId: b.id, command: probe, title: "lift" });
        const out = res.outputForAgent;
        console.log(`[srt live] from session B's sandbox:\n${out}`);
        expect(out).not.toContain(realA);
        expect(out).not.toContain(realB);
        expect(out).not.toContain(CAP);
        expect(out).toMatch(/b-cap=tcsentinel_[0-9a-f]{40}/);
        expect(out).toContain("b-own=200");
        expect(out).toContain("b-with-a-sentinel=401");
        // What B lifted from the process list (it can read A's command line): sentinels, never the real values.
        const bCwd = (await store.loadMeta(b.id))!.cwd!;
        const lifted = readFileSync(join(bCwd, "lifted.txt"), "utf8");
        expect(lifted).not.toContain(realA);
        expect(lifted).not.toContain(CAP);
        rmSync(join(bCwd, "lifted.txt"), { force: true });
        const aOut = (await holdA).outputForAgent;
        expect(aOut).not.toContain(realA);
        await engine.deleteSession(a.id);
        await engine.deleteSession(b.id);
      } finally {
        engine.shells.setAgentEnvProvider(null);
      }
    },
    180_000,
  );
});
