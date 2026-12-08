import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";

/** Errors Windows gives while another handle (an antivirus scan, the indexer, a reader) has the target open. */
const TRANSIENT = new Set(["EPERM", "EACCES", "EBUSY"]);
const ATTEMPTS = 10;

/**
 * Writes through a temp file and renames it into place, so a reader never sees
 * a half-written file. Windows refuses the rename while another handle has the
 * target open, so that is retried with a growing backoff (about half a second
 * in all). On final failure the temp file is removed and the error thrown.
 * `ops` is for tests.
 */
export async function writeFileAtomic(
  path: string,
  data: string,
  ops: { rename?: typeof rename } = {},
): Promise<void> {
  const doRename = ops.rename ?? rename;
  const tmp = `${path}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(tmp, data, "utf8");
    for (let attempt = 0; ; attempt++) {
      try {
        await doRename(tmp, path);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (attempt < ATTEMPTS - 1 && code && TRANSIENT.has(code)) {
          await new Promise((r) => setTimeout(r, 10 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}
