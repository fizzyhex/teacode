// `teacode-daemon sandbox-worker` (from source: `bun run sandbox/worker-main.ts`):
// one sandboxed session's host process. Reads the daemon's JSON lines on stdin,
// writes its own on stdout (see protocol.ts); stderr is its log. It ends when
// the daemon closes its stdin (or dies), resetting the sandbox on the way out,
// and every command it started ends with it (srt-win watches its holder).

import { srtBackend } from "./backend.ts";
import { lineParser, type DaemonToWorker, type WorkerToDaemon } from "./protocol.ts";
import { SandboxWorkerCore } from "./worker-core.ts";

export async function runSandboxWorker(): Promise<void> {
  const write = (msg: WorkerToDaemon) => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };
  const core = new SandboxWorkerCore(srtBackend(), write);
  let ending = false;
  const end = async (code: number) => {
    if (ending) return;
    ending = true;
    await core.shutdown().catch(() => {});
    process.exit(code);
  };
  const parse = lineParser<DaemonToWorker>(
    (msg) => {
      if (msg.t === "shutdown") void end(0);
      else core.handle(msg);
    },
    (line) => process.stderr.write(`[sandbox-worker] bad line: ${line.slice(0, 200)}\n`),
  );
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => parse(chunk));
  process.stdin.on("end", () => void end(0));
  process.stdin.on("error", () => void end(1));
  process.on("SIGTERM", () => void end(0));
  process.on("SIGINT", () => void end(0));
}

if (import.meta.main) await runSandboxWorker();
