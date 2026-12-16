// The sandbox core (sandbox/) with a fake backend: commands "sandboxed" by it
// run as plain bash, so these tests check the routing, the fail-closed
// paths, network asks and grants, and the session lifecycle, not srt itself
// (sandbox-live.test.ts runs the real thing, opt-in).

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionEngine } from "../engine/session-engine.ts";
import type { AskCallback, SandboxBackend } from "../sandbox/backend.ts";
import { overlaySrtWinEnv } from "../sandbox/backend.ts";
import { GRANT_IDLE_MS, grantFolderKey, SandboxGrantsStore } from "../sandbox/grants-store.ts";
import type { WorkerTransport } from "../sandbox/host.ts";
import type { DaemonToWorker, WorkerPolicy, WorkerToDaemon } from "../sandbox/protocol.ts";
import { SandboxService, type SandboxServiceDeps } from "../sandbox/service.ts";
import { DEFAULT_NETWORK_ALLOWLIST, onDefaultAllowlist } from "../sandbox/allowlist.ts";
import type { NetworkAnswer, NetworkAsk, SandboxAvailability } from "../sandbox/types.ts";
import { SandboxWorkerCore } from "../sandbox/worker-core.ts";
import { SharedPython, SHARED_PYTHON_PACKAGES } from "../sandbox/python.ts";
import { SessionStore } from "../storage/session-store.ts";
import { resolveBashExecutable } from "../tools/shell.ts";

const scratch = mkdtempSync(join(tmpdir(), "teacode-sandbox-"));
/** Harness services, shut down before the scratch folder goes (their sandbox.db is open: EBUSY on Windows). */
const services: SandboxService[] = [];
afterAll(async () => {
  await Promise.all(services.map((s) => s.shutdown()));
  rmSync(scratch, { recursive: true, force: true });
});

/** Runs commands as plain bash: what is tested is everything around srt. */
class FakeBackend implements SandboxBackend {
  policies: WorkerPolicy[] = [];
  wrapped: { command: string; cwd: string; env: Record<string, string> }[] = [];
  ask: AskCallback | null = null;
  failInit: string | null = null;
  resets = 0;
  async initialize(policy: WorkerPolicy, ask: AskCallback): Promise<void> {
    if (this.failInit) throw new Error(this.failInit);
    this.policies.push(policy);
    this.ask = ask;
  }
  async wrap(command: string, opts: { cwd: string; env: Record<string, string> }) {
    this.wrapped.push({ command, cwd: opts.cwd, env: opts.env });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    return { argv: [this.policies.at(-1)!.shell, "-c", command], env: { ...env, ...opts.env, PATH: process.env.PATH ?? "" } };
  }
  async reset(): Promise<void> {
    this.resets++;
  }
}

/** A worker in this process: the daemon's host talks to a SandboxWorkerCore directly. */
function inProcessTransport(backend: SandboxBackend): WorkerTransport {
  const msgCbs: ((m: WorkerToDaemon) => void)[] = [];
  const exitCbs: ((r: string) => void)[] = [];
  const core = new SandboxWorkerCore(backend, (m) => queueMicrotask(() => msgCbs.forEach((cb) => cb(m))));
  let closed = false;
  return {
    send: (m: DaemonToWorker) => queueMicrotask(() => !closed && core.handle(m)),
    onMessage: (cb) => void msgCbs.push(cb),
    onExit: (cb) => void exitCbs.push(cb),
    close: () => {
      if (closed) return;
      closed = true;
      void core.shutdown();
      exitCbs.forEach((cb) => cb("closed"));
    },
  };
}

const bash = resolveBashExecutable();

describe("srt-win argv env overlay", () => {
  test("replaces srt's own pair and adds new ones before `--`", () => {
    const argv = ["srt-win.exe", "exec", "--env", "PATH=C:\\old", "--env", "X=1", "--", "bash.exe", "-c", "echo"];
    expect(overlaySrtWinEnv(argv, { PATH: "C:\\new", TEACODE_SESSION_ID: "abc" })).toEqual([
      "srt-win.exe", "exec", "--env", "PATH=C:\\new", "--env", "X=1", "--env", "TEACODE_SESSION_ID=abc", "--", "bash.exe", "-c", "echo",
    ]);
    expect(() => overlaySrtWinEnv(["srt-win.exe", "bash"], { A: "b" })).toThrow();
  });
});

describe("default allowlist", () => {
  test("bare domains, subdomains and short links match; lookalikes and IPs don't", () => {
    for (const h of ["pypi.org", "www.google.com", "g.co", "html.duckduckgo.com", "en.wikipedia.org", "en.m.wikipedia.org", "upload.wikimedia.org", "w.wiki", "youtu.be", "www.youtube.com", "i.ytimg.com", "rr3---sn-abc.googlevideo.com", "player.vimeo.com", "i.vimeocdn.com", "cdn.discordapp.com", "media.discordapp.net", "x.com", "twitter.com", "pbs.twimg.com", "video.twimg.com", "t.co", "media.tenor.com", "tenor.com", "static.klipy.com", "ezgif.com", "s1.ezgif.com", "media2.giphy.com", "giphy.com", "gph.is", "EN.Wikipedia.org."]) {
      expect(onDefaultAllowlist(h)).toBe(true);
    }
    for (const h of ["evilwikipedia.org", "wikipedia.org.evil.com", "mail.google.com", "discord.com", "github.com", "nottwitter.com", "1.2.3.4", "example.com"]) {
      expect(onDefaultAllowlist(h)).toBe(false);
    }
  });
});

describe("grants store", () => {
  test("folder grants: reused for the same cwd, not another; 7 days idle and they're gone; use refreshes", () => {
    let now = 1_000_000;
    const db = new SandboxGrantsStore(":memory:", () => now);
    db.add("C:/work/a", "Example.com", 443, "owner");
    expect(db.use("C:/work/a", "example.com", 443)).not.toBeNull();
    expect(db.use("C:/work/a/", "example.com", 443)).not.toBeNull();
    expect(db.use("C:/work/b", "example.com", 443)).toBeNull();
    expect(db.use("C:/work/a", "example.com", 80)).toBeNull();
    // Used at day 6: good for 7 more days from then.
    now += 6 * 24 * 3600_000;
    expect(db.use("C:/work/a", "example.com", 443)).not.toBeNull();
    now += 6 * 24 * 3600_000;
    expect(db.use("C:/work/a", "example.com", 443)).not.toBeNull();
    // Then 7 days without use.
    now += GRANT_IDLE_MS;
    expect(db.use("C:/work/a", "example.com", 443)).toBeNull();
    expect(db.list("C:/work/a")).toEqual([]);
  });

  test("the start-up sweep drops idle grants", () => {
    let now = 5_000_000;
    const db = new SandboxGrantsStore(":memory:", () => now);
    db.add("/w", "a.com", 443);
    now += GRANT_IDLE_MS / 2;
    db.add("/w", "b.com", 443);
    now += GRANT_IDLE_MS / 2 + 1;
    expect(db.sweep()).toBe(1);
    expect(db.list("/w").map((g) => g.host)).toEqual(["b.com"]);
  });

  test("roots: released only when no session claims them", () => {
    const db = new SandboxGrantsStore(":memory:");
    db.addRoot("/shared", "s1");
    db.addRoot("/shared", "s2");
    db.addRoot("/own", "s1");
    expect(db.releaseSession("s1").sort()).toEqual([grantFolderKey("/own")]);
    expect(db.releaseSession("s2")).toEqual([grantFolderKey("/shared")]);
  });
});

describe("shared Python", () => {
  test("provisioned once with uv into <root>/python, packages into the managed interpreter", async () => {
    const root = mkdtempSync(join(scratch, "py-"));
    const python = join(root, "python", "cpython-3.12", process.platform === "win32" ? "python.exe" : "python3");
    const calls: { argv: string[]; env: Record<string, string> }[] = [];
    const run = async (argv: string[], env: Record<string, string>) => {
      calls.push({ argv, env });
      if (argv[1] === "python" && argv[2] === "install") {
        mkdirSync(join(root, "python", "cpython-3.12"), { recursive: true });
        writeFileSync(python, "");
      }
      return { code: 0, out: argv[2] === "find" ? `${python}\n` : "" };
    };
    const py = new SharedPython(root, () => "/bin/uv", run);
    expect(py.state.state).toBe("preparing");
    const [a, b] = await Promise.all([py.ensure(), py.ensure()]);
    expect(a).toEqual({ state: "ready", python, installDir: join(root, "python") });
    expect(b).toEqual(a);
    expect(calls.map((c) => c.argv.slice(1, 3).join(" "))).toEqual(["python install", "python find", "pip install"]);
    expect(calls[2]!.argv).toEqual(["/bin/uv", "pip", "install", "--python", python, "--break-system-packages", ...SHARED_PYTHON_PACKAGES]);
    expect(calls[0]!.env.UV_PYTHON_INSTALL_DIR).toBe(join(root, "python"));
    // A later daemon finds it ready on disk and runs nothing.
    const again = new SharedPython(root, () => "/bin/uv", async () => {
      throw new Error("should not run");
    });
    expect(again.state.state).toBe("ready");
  });

  test("no uv: nothing is downloaded and the state says so", async () => {
    const py = new SharedPython(mkdtempSync(join(scratch, "py-")), () => null, async () => {
      throw new Error("should not run");
    });
    expect((await py.ensure()).state).toBe("no-uv");
  });
});

/** A SandboxService on a real SessionStore, with the fake worker and a fake clock. */
function serviceHarness(opts: { asker?: (ask: NetworkAsk) => Promise<NetworkAnswer> } = {}) {
  const dir = mkdtempSync(join(scratch, "svc-"));
  const store = new SessionStore(
    { chatRoot: join(dir, "chat"), tmpRoot: join(dir, "tmp") },
    { sessionsRoot: () => join(dir, "sessions") },
  );
  const clock = { now: 10_000_000 };
  const turns = new Set<string>();
  const asks: NetworkAsk[] = [];
  const backend = new FakeBackend();
  const svc = new SandboxService({
    store,
    home: join(dir, "home"),
    isTurnRunning: (id) => turns.has(id),
    fork: async () => {
      throw new Error("no forks here");
    },
    sessionChanged: () => {},
    daemonUrl: () => "http://127.0.0.1:45678",
    shell: () => bash.binary,
    availability: async () => ({ ok: true }),
    transport: () => inProcessTransport(backend),
    stage: async () => ({ srtWin: process.platform === "win32" ? "C:\\fake\\srt-win.exe" : null, runtime: { binDir: join(dir, "bin"), uv: null } }),
    forgetRoots: async () => {},
    python: null,
    tools: null,
    now: () => clock.now,
    root: join(dir, "sbx-root"),
    dbPath: join(dir, "home", "sandbox.db"),
    log: () => {},
  });
  services.push(svc);
  svc.setNetworkAsker(async (ask) => {
    asks.push(ask);
    return opts.asker ? opts.asker(ask) : "deny";
  });
  return { svc, store, clock, turns, asks, backend, dir };
}

describe("network asks", () => {
  test("a folder grant is kept for that cwd and reused there only", async () => {
    const h = serviceHarness({ asker: async () => "folder" });
    const a = join(h.dir, "a");
    expect(await h.svc.handleAsk("s1", a, "Example.com", 443)).toEqual({ allow: true });
    expect(h.asks).toEqual([{ sessionId: "s1", cwd: a, host: "example.com", port: 443 }]);
    // Again, another session in the same folder: no asking.
    expect(await h.svc.handleAsk("s2", a, "example.com", 443)).toEqual({ allow: true });
    expect(h.asks.length).toBe(1);
    // Another folder asks again.
    await h.svc.handleAsk("s3", join(h.dir, "b"), "example.com", 443);
    expect(h.asks.length).toBe(2);
    // 7 days without use: asked again.
    h.clock.now += GRANT_IDLE_MS + 1;
    await h.svc.handleAsk("s1", a, "example.com", 443);
    expect(h.asks.length).toBe(3);
  });

  test("a turn answer lasts until the session's turn ends", async () => {
    const h = serviceHarness({ asker: async () => "turn" });
    h.turns.add("s1");
    expect(await h.svc.handleAsk("s1", h.dir, "x.dev", 443)).toEqual({ allow: true });
    expect(await h.svc.handleAsk("s1", h.dir, "x.dev", 443)).toEqual({ allow: true });
    expect(h.asks.length).toBe(1);
    // Never stored for the folder.
    expect(h.svc.grants().list(h.dir)).toEqual([]);
    h.turns.delete("s1");
    h.svc.onTurnEnded("s1");
    await h.svc.handleAsk("s1", h.dir, "x.dev", 443);
    expect(h.asks.length).toBe(2);
  });

  test("deny comes back with a reason; no asker denies; the turn's end denies an unanswered ask", async () => {
    const h = serviceHarness({ asker: async () => "deny" });
    const denied = await h.svc.handleAsk("s1", h.dir, "evil.example", 443);
    expect(denied.allow).toBe(false);
    if (!denied.allow) expect(denied.reason).toMatch(/evil\.example.*denied/);

    h.svc.setNetworkAsker(null);
    const nobody = await h.svc.handleAsk("s1", h.dir, "a.example", 443);
    expect(nobody.allow).toBe(false);

    // A person who never answers: the ask lasts as long as the turn.
    h.svc.setNetworkAsker(() => new Promise<NetworkAnswer>(() => {}));
    h.turns.add("s1");
    const waiting = h.svc.handleAsk("s1", h.dir, "slow.example", 443);
    await Bun.sleep(10);
    h.turns.delete("s1");
    h.svc.onTurnEnded("s1");
    const ended = await waiting;
    expect(ended.allow).toBe(false);
    if (!ended.allow) expect(ended.reason).toMatch(/turn ended/);
  });

  test("asks from the worker's proxy reach the asker with the session and its cwd", async () => {
    const h = serviceHarness({ asker: async () => "folder" });
    const meta = await h.store.createSession({ cwd: join(h.dir, "proj") });
    mkdirSync(join(h.dir, "proj"), { recursive: true });
    meta.sandbox = { enabled: true };
    await h.store.saveMeta(meta);
    const prepared = await h.svc.prepare(meta.id);
    expect(prepared?.ok).toBe(true);
    const policy = h.backend.policies[0]!;
    expect(policy.network.allowedDomains).toEqual([...DEFAULT_NETWORK_ALLOWLIST, "127.0.0.1:45678"]);
    expect(policy.filesystem.allowWrite.map(grantFolderKey)).toContain(grantFolderKey(join(h.dir, "proj")));
    // The daemon's secrets go in as sentinels, swapped back for its own port only.
    expect(policy.loopbackSecrets).toEqual({ targets: ["127.0.0.1:45678"] });
    // The session's folder is one daemon-side git treats as the sandbox's.
    expect(h.svc.writableRoots().map(grantFolderKey)).toContain(grantFolderKey(join(h.dir, "proj")));
    // Its sandbox folder is under the sandbox root, not teacode's temp root (which stays denied).
    expect(policy.filesystem.allowWrite.map(grantFolderKey)).toContain(grantFolderKey(join(h.dir, "sbx-root", "sessions", meta.id)));
    expect(await h.backend.ask!({ host: "api.example.com", port: 443 })).toBe(true);
    expect(h.asks).toEqual([{ sessionId: meta.id, cwd: join(h.dir, "proj"), host: "api.example.com", port: 443 }]);
    h.svc.setNetworkAsker(async () => "deny");
    const refused = await h.backend.ask!({ host: "other.example.com", port: 443 });
    expect(refused).toEqual({ allow: false, reason: expect.stringContaining("other.example.com") });
    await h.svc.shutdown();
  });
});

describe("sessions and shells", () => {
  let engine: SessionEngine;
  let backend: FakeBackend;
  let availability: SandboxAvailability;
  let forgotten: string[][];
  let root: string;

  beforeEach(async () => {
    await engine?.shutdown();
    root = mkdtempSync(join(scratch, "eng-"));
    backend = new FakeBackend();
    availability = { ok: true };
    forgotten = [];
    const store = new SessionStore(
      { chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") },
      { sessionsRoot: () => join(root, "sessions") },
    );
    const overrides: Partial<SandboxServiceDeps> = {
      availability: async () => availability,
      transport: () => inProcessTransport(backend),
      stage: async () => ({ srtWin: process.platform === "win32" ? "C:\\fake\\srt-win.exe" : null, runtime: { binDir: join(root, "bin"), uv: null } }),
      forgetRoots: async (roots) => void forgotten.push(roots),
      python: null,
      tools: null,
      root: join(root, "sbx-root"),
      dbPath: join(root, "home", "sandbox.db"),
      home: join(root, "home"),
      log: () => {},
    };
    engine = new SessionEngine({ store, sandbox: overrides });
  });

  afterAll(async () => {
    await engine?.shutdown();
  });

  async function sandboxedSession(): Promise<string> {
    const s = await engine.createSession({ cwd: join(root, "proj") });
    mkdirSync(join(root, "proj"), { recursive: true });
    await engine.sandbox.setSandboxed(s.id, true);
    return s.id;
  }

  test("a sandboxed session's bash runs through its worker; an unsandboxed one's doesn't", async () => {
    const plain = await engine.createSession({ cwd: root });
    const out1 = await engine.runBashFromMcp({ sessionId: plain.id, command: "echo plain-$((1+2))", title: "t" });
    expect(out1.outputForAgent).toContain("plain-3");
    expect(backend.wrapped).toEqual([]);

    const id = await sandboxedSession();
    const out2 = await engine.runBashFromMcp({ sessionId: id, command: 'echo boxed-$((2+2)) "$TEACODE_SESSION_ID" "$TEACODE_SANDBOXED"', title: "t" });
    expect(out2.outputForAgent).toContain(`boxed-4 ${id} 1`);
    expect(backend.wrapped.length).toBe(1);
    // The script is sourced from the session's sandbox folder, in its cwd.
    expect(backend.wrapped[0]!.command).toMatch(/^\. '.*\/sessions\/[0-9a-f]+\/scripts\/sh-[0-9a-f]+\.sh'$/);
    expect(grantFolderKey(backend.wrapped[0]!.cwd)).toBe(grantFolderKey(join(root, "proj")));
    // Only teacode's and the sandbox's variables go in, never the daemon's environment.
    expect(Object.keys(backend.wrapped[0]!.env)).not.toContain("TEACODE_HOME");
    expect((await engine.listSessions()).find((s) => s.id === id)?.sandboxed).toBe(true);
    expect((await engine.listSessions()).find((s) => s.id === plain.id)?.sandboxed).toBeUndefined();
  });

  test("attachments are copied where the sandbox can read them; an unreadable one keeps its path", async () => {
    const id = await sandboxedSession();
    const src = join(root, "chat", id, "media", "image-png-abc.png");
    mkdirSync(join(root, "chat", id, "media"), { recursive: true });
    writeFileSync(src, "png-bytes");
    const missing = join(root, "chat", id, "media", "gone.png");
    const copies = await engine.sandbox.readableAttachments(id, [src, missing]);
    const copy = copies.get(src)!;
    expect(grantFolderKey(copy)).toBe(grantFolderKey(join(root, "sbx-root", "sessions", id, "attachments", "image-png-abc.png")));
    expect(readFileSync(copy, "utf8")).toBe("png-bytes");
    expect(copies.has(missing)).toBe(false);
  });

  test("a background shell and a stop go through the worker too", async () => {
    const id = await sandboxedSession();
    const res = await engine.runBashFromMcp({ sessionId: id, command: "sleep 30", title: "bg", background: true });
    expect(res.outputForAgent).toContain("background shell");
    const running = engine.shells.listShells(id, { anyAgent: true });
    expect(running.length).toBe(1);
    expect(engine.shells.killShell(id, running[0]!.id, { quiet: true })).toBe(true);
    await Bun.sleep(300);
    expect(engine.sandbox.liveHost(id)?.runningCount ?? 0).toBe(0);
  });

  test("fails closed: unavailable, a bad folder, or a worker that can't start runs nothing", async () => {
    const id = await sandboxedSession();
    const marker = join(root, "proj", "ran.txt");
    availability = { ok: false, code: "not-installed", reason: "the sandbox isn't installed on this device" };
    // (The availability answer is cached briefly: a fresh service sees the new one.)
    const fresh = new SandboxService({ ...(engine.sandbox as unknown as { deps: SandboxServiceDeps }).deps });
    engine.shells.setSandbox(fresh);
    const out = await engine.runBashFromMcp({ sessionId: id, command: `echo x > '${marker.replace(/\\/g, "/")}'`, title: "t" });
    expect(out.outputForAgent).toContain("the sandbox isn't installed on this device");
    expect(existsSync(marker)).toBe(false);
    expect(backend.wrapped).toEqual([]);

    availability = { ok: true };
    backend.failInit = "WFP egress fence check failed";
    const fresh2 = new SandboxService({ ...(engine.sandbox as unknown as { deps: SandboxServiceDeps }).deps });
    engine.shells.setSandbox(fresh2);
    const out2 = await engine.runBashFromMcp({ sessionId: id, command: `echo x > '${marker.replace(/\\/g, "/")}'`, title: "t" });
    expect(out2.outputForAgent).toContain("WFP egress fence check failed");
    expect(existsSync(marker)).toBe(false);

    // The home folder is never a write root.
    backend.failInit = null;
    await engine.setSessionCwd(id, "~");
    const out3 = await engine.runBashFromMcp({ sessionId: id, command: "echo nope", title: "t" });
    expect(out3.outputForAgent).toMatch(/Not run/);
    expect(backend.wrapped).toEqual([]);
    await fresh.shutdown();
    await fresh2.shutdown();
  });

  test("a newly sandboxed session without a folder of its own gets a fresh one", async () => {
    const s = await engine.createSession({ cwd: "~" });
    await engine.sandbox.setSandboxed(s.id, true);
    const meta = await engine.store.loadMeta(s.id);
    expect(meta?.sandbox).toEqual({ enabled: true });
    expect(meta?.cwd).toBeTruthy();
    expect(meta?.cwd).not.toBe("~");
    expect(existsSync(meta!.cwd!)).toBe(true);
    expect(meta?.autoCwd).toBe(meta?.cwd);
  });

  test("deleting a sandboxed session forgets its kept write grants and removes its sandbox folder", async () => {
    const id = await sandboxedSession();
    await engine.runBashFromMcp({ sessionId: id, command: "true", title: "t" });
    const sbx = join(root, "sbx-root", "sessions", id);
    if (process.platform === "win32") expect(existsSync(sbx)).toBe(true);
    await engine.deleteSession(id);
    const roots = forgotten.flat();
    expect(roots).toContain(grantFolderKey(join(root, "proj")));
    expect(roots.length).toBe(2);
    expect(engine.sandbox.liveHost(id)).toBeUndefined();
    if (process.platform === "win32") expect(existsSync(sbx)).toBe(false);
  });

  test("a folder another sandboxed session still uses is not forgotten", async () => {
    const a = await sandboxedSession();
    const b = await sandboxedSession();
    await engine.runBashFromMcp({ sessionId: a, command: "true", title: "t" });
    await engine.runBashFromMcp({ sessionId: b, command: "true", title: "t" });
    await engine.deleteSession(a);
    expect(forgotten.flat()).not.toContain(grantFolderKey(join(root, "proj")));
  });

  test("changing a sandboxed session's folder restarts its worker and forgets the old folder", async () => {
    const id = await sandboxedSession();
    await engine.runBashFromMcp({ sessionId: id, command: "true", title: "t" });
    mkdirSync(join(root, "proj2"), { recursive: true });
    await engine.setSessionCwd(id, join(root, "proj2"));
    expect(forgotten.flat()).toContain(grantFolderKey(join(root, "proj")));
    await engine.runBashFromMcp({ sessionId: id, command: "true", title: "t" });
    expect(backend.policies.length).toBe(2);
    expect(backend.policies[1]!.filesystem.allowWrite.map(grantFolderKey)).toContain(grantFolderKey(join(root, "proj2")));
  });

  test("the start-up sweep forgets the roots of sessions that are gone", async () => {
    const id = await sandboxedSession();
    await engine.runBashFromMcp({ sessionId: id, command: "true", title: "t" });
    // As if it were deleted while the daemon was down.
    await engine.store.deleteSession(id);
    await engine.sandbox.sweepOnStart();
    expect(forgotten.flat()).toContain(grantFolderKey(join(root, "proj")));
  });

  test("forkSandboxed: the fork is sandboxed from its first turn, in a folder of its own", async () => {
    const src = await engine.createSession({ cwd: join(root, "proj") });
    mkdirSync(join(root, "proj"), { recursive: true });
    const forkId = await engine.sandbox.forkSandboxed(src.id, { title: "Friend's copy" });
    expect(forkId).not.toBe(src.id);
    const meta = await engine.store.loadMeta(forkId);
    expect(meta?.sandbox?.enabled).toBe(true);
    expect(meta?.title).toBe("Friend's copy");
    expect(grantFolderKey(meta!.cwd!)).not.toBe(grantFolderKey(join(root, "proj")));
    expect(await engine.sandbox.isSandboxed(forkId)).toBe(true);
    expect(await engine.sandbox.isSandboxed(src.id)).toBe(false);
    const out = await engine.runBashFromMcp({ sessionId: forkId, command: "echo in-fork", title: "t" });
    expect(out.outputForAgent).toContain("in-fork");
    expect(grantFolderKey(backend.wrapped[0]!.cwd)).toBe(grantFolderKey(meta!.cwd!));
  });

  test("turning the sandbox off stops the worker and forgets its roots", async () => {
    const id = await sandboxedSession();
    await engine.runBashFromMcp({ sessionId: id, command: "true", title: "t" });
    await engine.sandbox.setSandboxed(id, false);
    expect(await engine.sandbox.isSandboxed(id)).toBe(false);
    expect(forgotten.flat()).toContain(grantFolderKey(join(root, "proj")));
    const out = await engine.runBashFromMcp({ sessionId: id, command: "echo free", title: "t" });
    expect(out.outputForAgent).toContain("free");
    expect(backend.wrapped.length).toBe(1);
  });

  test("turning the sandbox off mid-turn stops the session's turns first (main and subagents); one that won't stop keeps it on", async () => {
    const id = await sandboxedSession();
    // Turns running inside the sandbox: the main agent's and a subagent's.
    const turns = (engine as unknown as { activeTurns: Map<string, AbortController> }).activeTurns;
    const main = new AbortController();
    const sub = new AbortController();
    turns.set(id, main);
    turns.set(`${id}:sub1`, sub);
    expect(engine.sandbox.isTurnRunning(id)).toBe(true);
    await engine.sandbox.setSandboxed(id, false);
    expect(main.signal.aborted).toBe(true);
    expect(sub.signal.aborted).toBe(true);
    expect(engine.isTurnRunning(id)).toBe(false);
    expect(await engine.sandbox.isSandboxed(id)).toBe(false);

    // A turn that doesn't stop: the sandbox stays on, and the caller hears why.
    const id2 = await sandboxedSession();
    const deps = (engine.sandbox as unknown as { deps: SandboxServiceDeps }).deps;
    const stuck = new SandboxService({ ...deps, isTurnRunning: () => true, stopTurns: async () => {} });
    services.push(stuck);
    await expect(stuck.setSandboxed(id2, false)).rejects.toThrow(/didn't stop/);
    expect((await engine.store.loadMeta(id2))?.sandbox?.enabled).toBe(true);
  });

  test("the agent note says what's writable, how the network works, and about Python", async () => {
    const id = await sandboxedSession();
    const meta = (await engine.store.loadMeta(id))!;
    const note = engine.sandbox.agentNote(meta);
    expect(note).toContain(join(root, "proj"));
    expect(note).toMatch(/asked of a person/);
    expect(note).toMatch(/uv not found|Python/);
  });
});
