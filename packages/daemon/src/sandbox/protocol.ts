// The line protocol between the daemon and a session's sandbox host worker
// (worker-main.ts): one JSON object per line, daemon → worker on the worker's
// stdin, worker → daemon on its stdout. The worker's stderr is its log.
//
// One worker per sandboxed session: srt's SandboxManager is a per-process
// singleton, and its network ask callback gets only {host, port}, so the
// process is what says which session asked.

/** The sandbox policy a worker is started with (srt's SandboxRuntimeConfig, the parts teacode sets). */
export interface WorkerPolicy {
  network: {
    /** Always allowed (the default allowlist and the daemon's own loopback port). Anything else is asked. */
    allowedDomains: string[];
    deniedDomains: string[];
  };
  filesystem: {
    denyRead: string[];
    /** Re-opened inside `denyRead` (srt ranks it first). macOS/Linux only: on Windows the profile is unreadable anyway. */
    allowRead?: string[];
    /** The session's cwd, its extra write roots and its sandbox folder. */
    allowWrite: string[];
    denyWrite: string[];
  };
  /** Windows: the staged srt-win.exe (C:\ProgramData\teacode\sandbox\<version>\srt-win.exe). */
  srtWinPath?: string;
  /** The shell commands run under (`bash -c <command>`): Git Bash on Windows, /bin/bash elsewhere. */
  shell: string;
  /**
   * A vendor host's (vendor-host.ts): terminate TLS in srt's proxy, so masked
   * credentials can be put back on the way out. Off for session workers.
   */
  tlsTerminate?: boolean;
  /**
   * Environment variables the sandbox sees only a sentinel of: the worker holds
   * the real value (a `secret` message) and srt's proxy puts it back in
   * requests to `injectHosts`, over verified TLS only.
   */
  credentials?: { envVars: Array<{ name: string; injectHosts: string[] }> };
  /**
   * The daemon's own loopback `host:port`s (what `tc` talks to). Secrets the
   * daemon hands a command for them (its session token, the turn's Discord
   * capability) go into the sandbox only as sentinels (`loopback-secret`):
   * srt's proxy, in this worker, puts the real value back in a request's
   * headers on its way to exactly one of these, and nowhere else. See
   * loopback-secrets.ts.
   */
  loopbackSecrets?: { targets: string[] };
  /**
   * A vendor host's own API sign-in that isn't one environment variable
   * (Codex's ChatGPT tokens): sentinels (`vendor-secret`) the proxy swaps for
   * real values in requests to these hosts and paths, over terminated TLS
   * only; one sent anywhere else is refused. See vendor-secrets.ts.
   */
  vendorSecrets?: { targets: Array<{ host: string; port?: number; paths: string[] }> };
}

export type DaemonToWorker =
  | { t: "init"; policy: WorkerPolicy }
  | {
      t: "run";
      id: string;
      /** Shell text, run as `<shell> -c <command>` inside the sandbox. */
      command: string;
      cwd: string;
      /** Laid over the environment the sandbox builds for the command (it inherits nothing else). */
      env: Record<string, string>;
      /** Keep the command's stdin open for `stdin` messages (a vendor agent's stream-json); else it gets none. */
      stdin?: boolean;
    }
  | { t: "stdin"; id: string; data: string /* base64 */ }
  | { t: "stdin-end"; id: string }
  /**
   * The real value of a masked credential (`policy.credentials`), kept in the
   * worker's own environment, outside the sandbox; sent before `init` and
   * again whenever it changes (a refreshed token).
   */
  | { t: "secret"; name: string; value: string }
  /**
   * A sentinel the sandbox may hold for a secret bound for the daemon
   * (`policy.loopbackSecrets`); `value: null` revokes it (its command ended).
   */
  | { t: "loopback-secret"; sentinel: string; value: string | null }
  /** A sentinel for the vendor's API sign-in (`policy.vendorSecrets`); `value: null` revokes it (its turn ended). */
  | { t: "vendor-secret"; sentinel: string; value: string | null }
  | { t: "kill"; id: string }
  | { t: "answer"; askId: string; allow: true }
  | { t: "answer"; askId: string; allow: false; reason: string }
  | { t: "shutdown" };

export type WorkerToDaemon =
  | { t: "ready" }
  | { t: "init-error"; message: string }
  | { t: "started"; id: string; pid: number }
  | { t: "out"; id: string; stream: "stdout" | "stderr"; data: string /* base64 */ }
  | { t: "eof"; id: string; stream: "stdout" | "stderr" }
  | { t: "exit"; id: string; code: number | null; signal: string | null }
  | { t: "spawn-error"; id: string; message: string }
  | { t: "ask"; askId: string; host: string; port: number }
  | { t: "log"; message: string };

/** Splits a byte stream into lines and parses each as JSON; bad lines go to `onBad`. */
export function lineParser<T>(onMessage: (msg: T) => void, onBad?: (line: string) => void): (chunk: string) => void {
  let buf = "";
  return (chunk: string) => {
    buf += chunk;
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        let msg: T | undefined;
        try {
          msg = JSON.parse(line) as T;
        } catch {
          onBad?.(line);
        }
        if (msg !== undefined) onMessage(msg);
      }
      nl = buf.indexOf("\n");
    }
  };
}
