import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// New sessions get a lazy folder under the sessions root (made at the first
// message). Point it at a scratch folder so no suite makes folders in the real home.
if (!process.env.TEACODE_SESSIONS_ROOT) {
  process.env.TEACODE_SESSIONS_ROOT = join(mkdtempSync(join(tmpdir(), "teacode-test-sessions-")), "teacode");
}
