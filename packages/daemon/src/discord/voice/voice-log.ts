// The voice log: what a call's worker and the daemon's side of it report, kept
// on disk (~/.teacode/voice/voice.log, the previous one as voice.log.1), so a
// call that went wrong can be looked into afterwards even where the daemon's
// own output goes nowhere (a scheduled task, a service).

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { voiceHome } from "./runtime.ts";

const MAX_BYTES = 1_000_000;

/** `log`, with each line also kept in the voice log. */
export function voiceLogger(home: string, log: (msg: string) => void): (msg: string) => void {
  const dir = voiceHome(home);
  const file = join(dir, "voice.log");
  return (msg) => {
    log(msg);
    try {
      mkdirSync(dir, { recursive: true });
      try {
        if (statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`);
      } catch {
        // Not there yet
      }
      appendFileSync(file, `${new Date().toISOString()} ${msg}\n`);
    } catch {
      // A log that can't be written never stops a call.
    }
  };
}
