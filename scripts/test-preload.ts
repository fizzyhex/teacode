import { plugin } from "bun";
import { setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killTrackedChildren } from "../packages/daemon/src/vendor-guard.ts";

/**
 * Loaded before every `bun test` run (bunfig.toml `[test] preload`), so no test
 * can forget these defaults:
 *
 *  - TEACODE_TEST=1: the vendor guard (packages/daemon/src/vendor-guard.ts) refuses
 *    to start a real agy/codex/copilot/claude/... CLI or vendor installer. A test
 *    that needs a vendor-shaped agent runs a stub from the temp folder.
 *  - TEACODE_DISABLE_NATIVE_PROVIDERS / TEACODE_DISABLE_LOCAL_MODELS: a default
 *    registry probes no vendor CLIs and no local model servers.
 *  - TEACODE_HOME / TEACODE_CHAT_DIR / TEACODE_TMP_DIR / TEACODE_SESSIONS_ROOT point
 *    at one scratch folder, so nothing reads or writes the real ~/.teacode, ~/.chat
 *    or the sessions root. TEACODE_PORT is never the real stack's 4789.
 *  - Every test gets a 30 s default timeout (setDefaultTimeout; bunfig timeout is ignored).
 *  - A watchdog ends the run (killing tracked children) if it hangs, and children
 *    a test left running are killed when the process exits.
 *
 * Values already in the environment win, so a run can still be pointed elsewhere.
 */
process.env.TEACODE_TEST = "1";
process.env.TEACODE_DISABLE_NATIVE_PROVIDERS ??= "1";
process.env.TEACODE_DISABLE_LOCAL_MODELS ??= "1";

const scratch = mkdtempSync(join(tmpdir(), "teacode-test-"));
process.env.TEACODE_HOME ??= join(scratch, "home");
process.env.TEACODE_CHAT_DIR ??= join(scratch, "chat");
process.env.TEACODE_TMP_DIR ??= join(scratch, "tmp");
// New sessions get a lazy folder under the sessions root (made at the first message).
process.env.TEACODE_SESSIONS_ROOT ??= join(scratch, "sessions", "teacode");
if (!process.env.TEACODE_PORT || process.env.TEACODE_PORT === "4789") process.env.TEACODE_PORT = "0";

process.on("exit", () => {
  killTrackedChildren();
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    // Best effort: the OS temp folder gets cleaned eventually.
  }
});

// bunfig `[test] timeout` isn't honored by this Bun, so set the per-test (and hook) default here.
// Tests that need longer pass their own. Bun puts its own 5 s back for every file after the first
// (1.4.5), and this preload runs only once, so it is set again as each test file is loaded.
const TEST_TIMEOUT_MS = Number(process.env.TEACODE_TEST_TIMEOUT_MS) || 30_000;
setDefaultTimeout(TEST_TIMEOUT_MS);
plugin({
  name: "test-timeout",
  setup(build) {
    build.onLoad({ filter: /\.test\.tsx?$/ }, async ({ path }) => {
      setDefaultTimeout(TEST_TIMEOUT_MS);
      return { contents: await Bun.file(path).text(), loader: path.endsWith("x") ? "tsx" : "ts" };
    });
  },
});

// A full run takes ~4 minutes. Past this it is hung (a test waiting on a child that
// never answers): kill what we started and fail instead of sitting there for hours.
const RUN_LIMIT_MS = Number(process.env.TEACODE_TEST_RUN_LIMIT_MS) || 20 * 60_000;
setTimeout(() => {
  killTrackedChildren();
  console.error(`bun test exceeded ${RUN_LIMIT_MS / 60_000} minutes: stopping it (TEACODE_TEST_RUN_LIMIT_MS).`);
  process.exit(124);
}, RUN_LIMIT_MS).unref();
