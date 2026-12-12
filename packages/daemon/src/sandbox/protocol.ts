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
    /** The session's cwd, its extra write roots and its sandbox folder. */
    allowWrite: string[];
    denyWrite: string[];
  };
  /** Windows: the staged srt-win.exe (C:\ProgramData\teacode\sandbox\<version>\srt-win.exe). */
  srtWinPath?: string;
  /** The shell commands run under (`bash -c <command>`): Git Bash on Windows, /bin/bash elsewhere. */
  shell: string;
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
    }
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
