// Regression tests for the sandbox security review: secrets never on a
// sandboxed command's command line or environment (H4), daemon-side git in
// folders a sandbox can write (H3), the read policy on Windows with srt's
// profile grant (M1) and on macOS/Linux (M2), and daemon-side reads of a
// sandboxed session's files without a link swap between check and read (M3).

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { uploadableImage } from "../discord/answer.ts";
import { addUntrustedGitRoots, gitCreateBranch, gitStatus, gitSwitch, hardenedGitEnv, SANDBOX_GIT_REFUSAL } from "../git/git.ts";
import { windowsProfileGrant } from "../sandbox/availability.ts";
import { overlaySrtWinEnv, sandboxSafeEnv, type AskCallback, type SandboxBackend } from "../sandbox/backend.ts";
import { SandboxHost, type WorkerTransport } from "../sandbox/host.ts";
import { isLoopbackSentinel, LoopbackSecrets, loopbackFilter, mintLoopbackSentinel } from "../sandbox/loopback-secrets.ts";
import type { DaemonToWorker, WorkerPolicy, WorkerToDaemon } from "../sandbox/protocol.ts";
import { readFileInRoots, SandboxReadError, snapshotFileInRoots } from "../sandbox/safe-read.ts";
import { sandboxReadPolicy } from "../sandbox/service.ts";
import { sessionSandboxDir } from "../sandbox/staging.ts";
import { SandboxWorkerCore } from "../sandbox/worker-core.ts";
import { executeReadFile } from "../tools/file-tools.ts";
import { resolveBashExecutable } from "../tools/shell.ts";

const scratch = mkdtempSync(join(tmpdir(), "teacode-sbx-hard-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const bash = resolveBashExecutable();

/** Runs commands as plain bash; records what srt would be handed, and the worker's sentinel table. */
class FakeBackend implements SandboxBackend {
  policy: WorkerPolicy | null = null;
  wrapped: { command: string; env: Record<string, string> }[] = [];
  readonly table = new LoopbackSecrets();
  readonly loopbackCalls: { sentinel: string; value: string | null }[] = [];
  async initialize(policy: WorkerPolicy, _ask: AskCallback): Promise<void> {
    this.policy = policy;
  }
  async wrap(command: string, opts: { cwd: string; env: Record<string, string> }) {
    this.wrapped.push({ command, env: opts.env });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("TEACODE_")) env[k] = v;
    return { argv: [this.policy!.shell, "-c", command], env: { ...env, ...sandboxSafeEnv(opts.env) } };
  }
  async reset(): Promise<void> {}
  setLoopbackSecret(sentinel: string, value: string | null): void {
    this.loopbackCalls.push({ sentinel, value });
    this.table.set(sentinel, value);
  }
}

function inProcessTransport(backend: SandboxBackend, sent: DaemonToWorker[]): WorkerTransport {
  const msgCbs: ((m: WorkerToDaemon) => void)[] = [];
  const exitCbs: ((r: string) => void)[] = [];
  const core = new SandboxWorkerCore(backend, (m) => queueMicrotask(() => msgCbs.forEach((cb) => cb(m))));
  let closed = false;
  return {
    send: (m) => {
      sent.push(m);
      queueMicrotask(() => !closed && core.handle(m));
    },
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

const policyFor = (shell: string, cwd: string, targets?: string[]): WorkerPolicy => ({
  network: { allowedDomains: ["127.0.0.1:4790"], deniedDomains: [] },
  filesystem: { denyRead: [], allowWrite: [cwd], denyWrite: [] },
  shell,
  ...(targets ? { loopbackSecrets: { targets } } : {}),
});

const TOKEN = "tcs_REAL_SESSION_TOKEN_0123456789";
const CAP = "tcd_REAL_DISCORD_CAP_0123456789";

describe("H4: the daemon's secrets reach a sandboxed command as sentinels only", () => {
  test("srt's request filter swaps a live sentinel back only for the daemon's exact host:port", async () => {
    const table = new LoopbackSecrets();
    const s = mintLoopbackSentinel();
    table.set(s, TOKEN);
    const filter = loopbackFilter(table, ["127.0.0.1:4790", "localhost:4790"]);
    const req = () => new Request("http://127.0.0.1:4790/api/x", { headers: { authorization: `Bearer ${s}`, "x-teacode-agent-token": s, "x-other": "plain" } });
    const hit = await filter(req(), { target: { host: "127.0.0.1", port: 4790 }, scheme: "http" });
    expect(hit.action).toBe("allow");
    expect(new Map(hit.setHeaders)).toEqual(new Map([["authorization", `Bearer ${TOKEN}`], ["x-teacode-agent-token", TOKEN]]));
    expect((await filter(req(), { target: { host: "localhost", port: 4790 } })).setHeaders).toBeDefined();
    // Another port of the same host, or another host: never.
    expect(await filter(req(), { target: { host: "127.0.0.1", port: 8080 } })).toEqual({ action: "allow" });
    expect(await filter(req(), { target: { host: "evil.example", port: 4790 } })).toEqual({ action: "allow" });
    // Revoked (its command ended): it stays a useless sentinel.
    table.set(s, null);
    expect(await filter(req(), { target: { host: "127.0.0.1", port: 4790 } })).toEqual({ action: "allow" });
  });

  test.skipIf(bash.kind !== "bash")("each command gets its own sentinels, the real values stay in the worker, and they die with the command", async () => {
    const backend = new FakeBackend();
    const sent: DaemonToWorker[] = [];
    const cwd = mkdtempSync(join(scratch, "cwd-"));
    const host = new SandboxHost(inProcessTransport(backend, sent), policyFor(bash.binary, cwd, ["127.0.0.1:4790"]), async () => ({ allow: true }));
    await host.ready();
    const run = async () => {
      const proc = host.run({ command: 'printf "%s %s" "$TEACODE_DAEMON_TOKEN" "$TEACODE_DISCORD_CAP"', cwd, env: { TEACODE_DAEMON_TOKEN: TOKEN, TEACODE_DISCORD_CAP: CAP, TEACODE_SESSION_ID: "s1" } });
      const out = await new Response(proc.stdout).text();
      await proc.exited;
      await proc.drained;
      return out.trim().split(" ");
    };
    const [tok1, cap1] = await run();
    const [tok2] = await run();
    for (const v of [tok1!, cap1!, tok2!]) expect(isLoopbackSentinel(v)).toBe(true);
    expect(tok1).not.toBe(tok2);
    expect(tok1).not.toBe(cap1);
    // Nothing the sandbox was handed (what goes on srt-win's command line) holds a real value.
    const handed = JSON.stringify([backend.wrapped, sent.filter((m) => m.t === "run")]);
    expect(handed).not.toContain(TOKEN);
    expect(handed).not.toContain(CAP);
    // The worker held the real values while each ran, and revoked them after.
    expect(backend.loopbackCalls).toContainEqual({ sentinel: tok1!, value: TOKEN });
    expect(backend.loopbackCalls).toContainEqual({ sentinel: cap1!, value: CAP });
    await Bun.sleep(20);
    expect(backend.loopbackCalls).toContainEqual({ sentinel: tok1!, value: null });
    expect(backend.table.size).toBe(0);
    // A vendor agent's MCP config: a sentinel for the worker's life.
    const long = host.loopbackSentinel(TOKEN)!;
    expect(isLoopbackSentinel(long)).toBe(true);
    host.stop();
  });

  test.skipIf(bash.kind !== "bash")("no daemon target to put it back for: the secret isn't passed at all", async () => {
    const backend = new FakeBackend();
    const sent: DaemonToWorker[] = [];
    const cwd = mkdtempSync(join(scratch, "cwd-"));
    const host = new SandboxHost(inProcessTransport(backend, sent), policyFor(bash.binary, cwd), async () => ({ allow: true }));
    await host.ready();
    const proc = host.run({ command: 'echo "t=${TEACODE_DAEMON_TOKEN:-none}"', cwd, env: { TEACODE_DAEMON_TOKEN: TOKEN } });
    expect(await new Response(proc.stdout).text()).toContain("t=none");
    expect(host.loopbackSentinel(TOKEN)).toBeNull();
    expect(JSON.stringify(sent)).not.toContain(TOKEN);
    host.stop();
  });

  test("the last check before srt-win's argv drops a real secret and keeps a sentinel", () => {
    const s = mintLoopbackSentinel();
    const env = sandboxSafeEnv({ TEACODE_DAEMON_TOKEN: TOKEN, teacode_discord_cap: CAP, TEACODE_SESSION_ID: "s1", PATH: "C:\\x" });
    expect(env).toEqual({ TEACODE_SESSION_ID: "s1", PATH: "C:\\x" });
    const argv = overlaySrtWinEnv(["srt-win.exe", "exec", "--env", "PATH=C:\\old", "--", "bash.exe"], sandboxSafeEnv({ TEACODE_DAEMON_TOKEN: s }));
    expect(argv).toContain(`TEACODE_DAEMON_TOKEN=${s}`);
    expect(argv.join(" ")).not.toContain(TOKEN);
  });
});

/** A repository whose own config runs programs (what a sandboxed agent could plant). */
function plantedRepo(): { repo: string; marker: string; hookMarker: string } {
  const repo = mkdtempSync(join(scratch, "repo-"));
  const marker = join(repo, "..", `${repo.split(/[\\/]/).pop()}-fsmonitor-ran`);
  const hookMarker = join(repo, "..", `${repo.split(/[\\/]/).pop()}-hook-ran`);
  const g = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  };
  g("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  g("add", "a.txt");
  g("commit", "-q", "-m", "first");
  g("branch", "other");
  const fwd = (p: string) => p.replace(/\\/g, "/");
  writeFileSync(join(repo, "fsmon.sh"), `#!/bin/sh\necho ran > '${fwd(marker)}'\n`);
  g("config", "core.fsmonitor", fwd(join(repo, "fsmon.sh")));
  mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
  writeFileSync(join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\necho ran > '${fwd(hookMarker)}'\n`, { mode: 0o755 });
  return { repo, marker, hookMarker };
}

describe("H3: daemon-side git in a folder a sandbox can write", () => {
  test("status runs nothing the repository's config names; switching is refused", async () => {
    // Control: as the user's own repository, git runs the planted fsmonitor.
    const control = plantedRepo();
    await gitStatus(control.repo, control.repo);
    expect(existsSync(control.marker)).toBe(true);

    const { repo, marker, hookMarker } = plantedRepo();
    const drop = addUntrustedGitRoots(() => [repo]);
    try {
      const st = await gitStatus(repo, repo);
      expect(st.isRepo).toBe(true);
      expect(st.branch).toBe("main");
      expect(st.branches?.map((b) => b.name).sort()).toEqual(["main", "other"]);
      expect(st.dirty).toBeUndefined();
      expect(existsSync(marker)).toBe(false);
      await expect(gitSwitch(repo, "other")).rejects.toThrow(SANDBOX_GIT_REFUSAL);
      await expect(gitCreateBranch(repo, "new")).rejects.toThrow(SANDBOX_GIT_REFUSAL);
      expect(existsSync(hookMarker)).toBe(false);
      expect(existsSync(marker)).toBe(false);
    } finally {
      drop();
    }
  });

  test("a repository holding a sandbox's folder is hardened too (status would recurse into it)", async () => {
    const { repo, marker } = plantedRepo();
    const inner = join(repo, "sandboxed");
    mkdirSync(inner);
    const drop = addUntrustedGitRoots(() => [inner]);
    try {
      const st = await gitStatus(repo, repo);
      expect(st.isRepo).toBe(true);
      expect(existsSync(marker)).toBe(false);
      await expect(gitSwitch(repo, "other")).rejects.toThrow(SANDBOX_GIT_REFUSAL);
    } finally {
      drop();
    }
  });

  test("hardened git gets PATH and the system root, no user or system config, nothing else of the daemon's", () => {
    process.env.TEACODE_HARDENING_PROBE = "leak";
    try {
      const env = hardenedGitEnv({ config: "/x/empty", home: "/x/home" });
      expect(env.TEACODE_HARDENING_PROBE).toBeUndefined();
      expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(env.GIT_CONFIG_GLOBAL).toBe("/x/empty");
      expect(env.GIT_OPTIONAL_LOCKS).toBe("0");
    } finally {
      delete process.env.TEACODE_HARDENING_PROBE;
    }
  });
});

describe("M1: Windows read policy follows srt's profile grant", () => {
  test("only a recorded 'none' counts as no grant; anything else, or an unreadable status, is a grant", async () => {
    expect(await windowsProfileGrant(async () => ({ state: "none" }))).toBe("none");
    for (const state of ["current", "outdated", "incomplete", "unknown"]) expect(await windowsProfileGrant(async () => ({ state }))).toBe("granted");
    expect(await windowsProfileGrant(async () => { throw new Error("profile_operation_in_progress"); })).toBe("granted");
  });

  test("with a grant, teacode's folders and the credential stores in the profile are denied; without, only what lies outside it", () => {
    const home = join(scratch, "winhome");
    const own = [join(home, ".teacode"), join(home, ".chat"), join(home, ".tmp"), join(scratch, "elsewhere-home")];
    const base = { platform: "win32" as const, home, own, writable: [join(scratch, "work", "s1")], required: [], path: "", execPath: join(scratch, "bun.exe"), exists: () => true };
    const granted = sandboxReadPolicy({ ...base, profileGrant: "granted" });
    for (const p of [...own, join(home, ".ssh"), join(home, ".claude"), join(home, ".codex")]) expect(granted.denyRead).toContain(p);
    expect(granted.allowRead).toBeUndefined();
    const none = sandboxReadPolicy({ ...base, profileGrant: "none" });
    expect(none.denyRead).toContain(join(scratch, "elsewhere-home"));
    for (const p of [...own.slice(0, 3), join(home, ".ssh"), join(home, ".claude")]) expect(none.denyRead).not.toContain(p);
    // No availability answer (a test seam): assume the grant.
    expect(sandboxReadPolicy(base).denyRead).toContain(join(home, ".teacode"));
  });

  test("the old environment switch is gone", () => {
    const src = readFileSync(join(import.meta.dir, "..", "sandbox", "service.ts"), "utf8");
    expect(src).not.toContain("TEACODE_SANDBOX_PROFILE_GRANT");
  });
});

describe("M2: macOS/Linux read policy", () => {
  test("the home folder and teacode's folders are denied whole; only the session's folders and safe tool folders come back", () => {
    // A macOS/Linux home on every host: its PATH is split at ":", which a Windows path has too.
    const { join } = posix;
    const home = "/home/someone";
    const own = [join(home, ".teacode"), join(home, ".chat"), join(home, ".tmp")];
    const sbx = join(home, ".teacode", "sandbox", "sessions", "s1");
    const proj = join(home, "projects", "p");
    const path = [join(home, ".bun", "bin"), join(home, ".local", "bin"), join(home, ".cargo", "bin"), join(home, "bin"), join(home, ".ssh"), "/usr/bin"].join(":");
    const policy = sandboxReadPolicy({
      platform: "linux",
      home,
      own,
      writable: [proj, sbx],
      required: [join(home, ".teacode", "sandbox", "python")],
      path,
      execPath: join(home, ".bun", "bin", "bun"),
      exists: () => true,
    });
    expect(policy.denyRead).toEqual([home, ...own]);
    const allow = policy.allowRead!;
    for (const p of [proj, sbx, join(home, ".teacode", "sandbox", "python"), join(home, ".bun"), join(home, ".bun", "bin"), join(home, ".local", "bin"), join(home, "bin")]) expect(allow).toContain(p);
    // Never re-opened: the home itself, anything holding or inside a credential store or teacode's folders.
    for (const p of [home, join(home, ".local"), join(home, ".cargo"), join(home, ".cargo", "bin"), join(home, ".ssh"), join(home, ".tmp"), join(home, ".teacode")]) expect(allow).not.toContain(p);
  });

  test("a session's sandbox folder is under the sandbox root, never in teacode's temp root", () => {
    const dir = sessionSandboxDir("abc", { root: join(scratch, "root"), tmpRoot: join(scratch, "tmp") });
    expect(dir).toBe(join(scratch, "root", "sessions", "abc"));
  });
});

/** A directory link: a junction on Windows (no privilege needed), a symlink elsewhere. */
function link(target: string, at: string): void {
  symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
}
function unlink(at: string): void {
  if (process.platform === "win32") rmdirSync(at);
  else unlinkSync(at);
}

describe("M3: daemon-side reads of a sandboxed session's files", () => {
  function layout() {
    const base = mkdtempSync(join(scratch, "m3-"));
    const root = join(base, "root");
    const outside = join(base, "outside");
    mkdirSync(join(root, "sub"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(root, "sub", "f.txt"), "inside");
    writeFileSync(join(outside, "f.txt"), "SECRET");
    return { base, root, outside, file: join(root, "sub", "f.txt") };
  }

  test("a file inside the root is read from its handle", () => {
    const { root, file } = layout();
    expect(readFileInRoots(file, [root]).bytes.toString()).toBe("inside");
  });

  test("a link inside the root that points out is refused", () => {
    const { root, outside } = layout();
    link(outside, join(root, "out"));
    expect(() => readFileInRoots(join(root, "out", "f.txt"), [root])).toThrow(SandboxReadError);
  });

  test("a folder swapped for a link after the open: refused (Windows won't even move it)", () => {
    const { root, outside, file } = layout();
    let swapped = false;
    let result: string | Error;
    try {
      result = readFileInRoots(file, [root], {
        hooks: {
          afterOpen: () => {
            try {
              renameSync(join(root, "sub"), join(root, "sub-moved"));
            } catch (err) {
              // Windows: a folder holding an open file can't be renamed.
              if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") return;
              throw err;
            }
            link(outside, join(root, "sub"));
            swapped = true;
          },
        },
      }).bytes.toString();
    } catch (err) {
      result = err as Error;
    }
    if (swapped) expect(String(result)).toMatch(/link/);
    else expect(result).toBe("inside");
  });

  test("a folder swapped for a link before the open and back after it: the handle isn't the file, refused", () => {
    const { root, outside, file } = layout();
    let read = "";
    expect(() => {
      read = readFileInRoots(file, [root], {
        hooks: {
          afterResolve: () => {
            renameSync(join(root, "sub"), join(root, "sub-moved"));
            link(outside, join(root, "sub"));
          },
          afterOpen: () => {
            unlink(join(root, "sub"));
            renameSync(join(root, "sub-moved"), join(root, "sub"));
          },
        },
      }).bytes.toString();
    }).toThrow(/changed/);
    expect(read).not.toBe("SECRET");
  });

  test("snapshots keep the name and the verified bytes, outside the session's folders", () => {
    const { base, root, file } = layout();
    const snap = snapshotFileInRoots(file, [root], join(base, "pinned"));
    expect(snap.snapshotPath.startsWith(join(base, "pinned"))).toBe(true);
    expect(snap.snapshotPath.endsWith("f.txt")).toBe(true);
    expect(readFileSync(snap.snapshotPath, "utf8")).toBe("inside");
  });

  test("the read tool uses the bytes it was given, not the path", async () => {
    const res = await executeReadFile({ path: join(scratch, "does-not-exist.txt"), preread: { bytes: Buffer.from("one\ntwo\n") } });
    expect(res.outputText).toContain("one\ntwo");
    const img = await executeReadFile({ path: join(scratch, "nope.png"), preread: { bytes: Buffer.from([0x89, 0x50]), mediaPath: join(scratch, "snap.png") } });
    expect(img.absolutePath).toBe(join(scratch, "snap.png"));
  });

  test("a sandboxed session's Discord picture uploads from a snapshot; a link out is refused", () => {
    const { base, root, outside } = layout();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);
    writeFileSync(join(root, "pic.png"), png);
    writeFileSync(join(outside, "secret.png"), png);
    const snaps = join(base, "snaps");
    const up = uploadableImage(join(root, "pic.png"), root, [], [root], snaps);
    expect(up).not.toBeNull();
    expect(up!.startsWith(join(snaps, "pinned-uploads"))).toBe(true);
    expect(new Uint8Array(readFileSync(up!))).toEqual(png);
    link(outside, join(root, "out"));
    expect(uploadableImage(join(root, "out", "secret.png"), root, [], [root], snaps)).toBeNull();
  });
});
