// The daemon's end of the voice worker: starts it (the compiled daemon itself
// with `voice-worker`, or bun on worker/main.ts from source), and carries
// protocol.ts lines both ways. Tests and the rig use an in-process transport.

import { spawn, type Subprocess } from "bun";
import { fileURLToPath } from "node:url";
import { isCompiled } from "../../runtime.ts";
import { trackChild } from "../../vendor-guard.ts";
import { lineParser, type DaemonToVoice, type VoiceToDaemon } from "./protocol.ts";

export interface VoiceTransport {
  send(msg: DaemonToVoice): void;
  onMessage(cb: (msg: VoiceToDaemon) => void): void;
  onExit(cb: (reason: string) => void): void;
  close(): void;
}

export function voiceWorkerCommand(): string[] {
  if (isCompiled()) return [process.execPath, "voice-worker"];
  return [process.execPath || "bun", "run", fileURLToPath(new URL("./worker/main.ts", import.meta.url))];
}

export function processVoiceTransport(argv = voiceWorkerCommand(), env: Record<string, string | undefined> = process.env): VoiceTransport {
  const proc: Subprocess<"pipe", "pipe", "pipe"> = spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env, windowsHide: true });
  trackChild(proc);
  const messageCbs: ((msg: VoiceToDaemon) => void)[] = [];
  const exitCbs: ((reason: string) => void)[] = [];
  let exited = false;
  let stderrTail = "";
  const parse = lineParser<VoiceToDaemon>((msg) => {
    for (const cb of messageCbs) cb(msg);
  });
  void (async () => {
    const dec = new TextDecoder();
    try {
      for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) parse(dec.decode(chunk, { stream: true }));
    } catch {
      // Closed
    }
  })();
  void (async () => {
    const dec = new TextDecoder();
    try {
      for await (const chunk of proc.stderr as unknown as AsyncIterable<Uint8Array>) stderrTail = (stderrTail + dec.decode(chunk, { stream: true })).slice(-2000);
    } catch {
      // Closed
    }
  })();
  void proc.exited.then((code) => {
    exited = true;
    const tail = stderrTail.trim().split(/\r?\n/).slice(-3).join(" | ");
    for (const cb of exitCbs) cb(`the voice worker stopped (exit ${code})${tail ? `: ${tail}` : ""}`);
  });
  return {
    send(msg) {
      if (exited) return;
      try {
        proc.stdin.write(`${JSON.stringify(msg)}\n`);
        proc.stdin.flush();
      } catch {
        // Going away: onExit tells.
      }
    },
    onMessage: (cb) => void messageCbs.push(cb),
    onExit: (cb) => void exitCbs.push(cb),
    close() {
      if (exited) return;
      try {
        proc.stdin.write(`${JSON.stringify({ t: "shutdown" } satisfies DaemonToVoice)}\n`);
        proc.stdin.end();
      } catch {
        // Gone
      }
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // Gone
        }
      }, 3_000);
      timer.unref?.();
    },
  };
}

/** Both ends in one process: `handler` plays the worker (tests, the rig). */
export function inProcessVoiceTransport(handler: (msg: DaemonToVoice, reply: (m: VoiceToDaemon) => void) => void): VoiceTransport {
  const messageCbs: ((msg: VoiceToDaemon) => void)[] = [];
  const exitCbs: ((reason: string) => void)[] = [];
  const reply = (m: VoiceToDaemon) => queueMicrotask(() => {
    for (const cb of messageCbs) cb(m);
  });
  return {
    send: (msg) => handler(msg, reply),
    onMessage: (cb) => void messageCbs.push(cb),
    onExit: (cb) => void exitCbs.push(cb),
    close: () => {
      for (const cb of exitCbs) cb("closed");
    },
  };
}
