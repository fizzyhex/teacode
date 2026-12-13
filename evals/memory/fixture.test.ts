import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskById } from "./lib/catalog.ts";
import { materialize } from "./lib/fixture.ts";

// A process that still has the work folder as its working directory (Claude Code's, after a task)
// makes removing the folder fail with EBUSY on Windows. materialize must reset it in place.
test("materialize resets a work folder that another process is sitting in", async () => {
  const root = mkdtempSync(join(tmpdir(), "evals-fixture-"));
  const work = join(root, "work");
  try {
    materialize(work, taskById("A02"));
    writeFileSync(join(work, "leftover.txt"), "from the previous task");
    const holder = Bun.spawn(["node", "-e", "setTimeout(() => {}, 20000)"], { cwd: work, stdout: "ignore", stderr: "ignore" });
    try {
      await Bun.sleep(1500); // let it start, so the folder is really in use
      materialize(work, taskById("B04"));
      expect(existsSync(join(work, "leftover.txt"))).toBe(false);
      expect(existsSync(join(work, "inbox", "401.json"))).toBe(true);
      expect(existsSync(join(work, "inbox", "101.json"))).toBe(false);
      expect(readFileSync(join(work, "README.md"), "utf8")).toContain("ledgerlite");
    } finally {
      holder.kill();
      await holder.exited;
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}, 60_000);
