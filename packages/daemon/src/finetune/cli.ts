// `teacode-daemon finetune export [--model <provider/id>] [--out <file>] [--thinking] [--no-tool-steps]`:
// the accepted pairs as TRL DPO JSONL, as the Prose lab's "Export for DPO" writes them.

import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { exportJsonl } from "./export.ts";
import { FineTuneStore } from "./store.ts";

const USAGE = "usage: teacode-daemon finetune export [--model <provider/id>] [--out <file>] [--thinking] [--no-tool-steps]";

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** Returns the exit code. */
export function runFineTuneCommand(args: string[], home: string): number {
  if (args[0] !== "export") {
    console.error(USAGE);
    return 2;
  }
  const path = join(home, "finetune.db");
  if (!existsSync(path)) {
    console.error(`No Fine Tune pairs yet (${path} doesn't exist).`);
    return 1;
  }
  const store = new FineTuneStore(path);
  try {
    const model = flag(args, "--model");
    const { jsonl, rows } = exportJsonl(store, {
      ...(model ? { model } : {}),
      includeThinking: args.includes("--thinking"),
      dropToolSteps: args.includes("--no-tool-steps"),
    });
    const out = flag(args, "--out");
    if (out) {
      writeFileSync(resolve(out), jsonl);
      console.error(`${rows} pair${rows === 1 ? "" : "s"} written to ${resolve(out)}`);
    } else process.stdout.write(jsonl);
    return 0;
  } finally {
    store.close();
  }
}
