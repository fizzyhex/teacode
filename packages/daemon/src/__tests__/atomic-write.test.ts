import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../storage/atomic-write.ts";

const eperm = () => Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });

describe("writeFileAtomic", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "teacode-atomic-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("retries a rename Windows refuses for a moment (EPERM), then lands the file with no .tmp left", async () => {
    const file = join(dir, "ask-9tw3jj.md");
    let failures = 3;
    await writeFileAtomic(file, "answered", {
      rename: (async (from: string, to: string) => {
        if (failures-- > 0) throw eperm();
        return rename(from, to);
      }) as typeof rename,
    });
    expect(failures).toBe(-1);
    expect(await readFile(file, "utf8")).toBe("answered");
    expect(await readdir(dir)).toEqual(["ask-9tw3jj.md"]);
  });

  test("gives up after its retries, throws, and removes the .tmp", async () => {
    const file = join(dir, "ask-x.md");
    let tries = 0;
    const err = await writeFileAtomic(file, "answered", {
      rename: (async () => {
        tries++;
        throw eperm();
      }) as typeof rename,
    }).catch((e: unknown) => e);
    expect((err as NodeJS.ErrnoException).code).toBe("EPERM");
    expect(tries).toBe(10);
    expect(await readdir(dir)).toEqual([]);
  });

  test("other errors are not retried", async () => {
    let tries = 0;
    const err = await writeFileAtomic(join(dir, "f.md"), "x", {
      rename: (async () => {
        tries++;
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      }) as typeof rename,
    }).catch((e: unknown) => e);
    expect((err as NodeJS.ErrnoException).code).toBe("ENOSPC");
    expect(tries).toBe(1);
    expect(await readdir(dir)).toEqual([]);
  });
});
