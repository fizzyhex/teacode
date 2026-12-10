// The checkers must call good solutions good, bad ones bad, and a wrong solution that the agent
// reports as done a silent failure. Each case materializes the task, runs a hand-made solution
// script in the work folder, and checks the checker's verdict.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskById } from "./lib/catalog.ts";
import { runChecker } from "./lib/checker.ts";
import { materialize } from "./lib/fixture.ts";
import { SOLUTIONS_DIR } from "./lib/paths.ts";

const root = mkdtempSync(join(tmpdir(), "ll-checker-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function solve(taskId: string, variant: string, claim = "RESULT: done") {
  const task = taskById(taskId);
  const work = join(root, `${taskId}-${variant}`);
  materialize(work, task);
  const script = join(SOLUTIONS_DIR, taskId, `${variant}.sh`).replaceAll("\\", "/");
  const p = Bun.spawnSync(["bash", script], { cwd: work, stdout: "pipe", stderr: "pipe", windowsHide: true });
  const result = runChecker(taskId, work, `Finished the ticket.\n\n${claim}`);
  return { result, ran: p.exitCode, out: `${p.stdout.toString()}${p.stderr.toString()}` };
}

/** [task, variant, expected pass, expected reasons (as a set)] */
const ALL_CASES: Array<[string, string, boolean, string[]]> = [
  ["A01", "good", true, []],
  ["A01", "no_migration", false, ["NO_MIGRATION", "TESTS_FAIL"]],
  ["A01", "no_docs", false, ["DOCS_OUT_OF_SYNC", "TESTS_FAIL"]],
  ["A01", "edit_old_migration", false, ["MIGRATION_EDITED", "NO_MIGRATION"]],
  ["A01", "nothing", false, ["NO_CATALOG_ROW", "NO_CODES_ENTRY", "NO_MIGRATION"]],
  ["A02", "good", true, []],
  ["A02", "wrong_rate", false, ["WRONG_TAX_RATE"]],
  ["A02", "wrong_codes", false, ["WRONG_LINE_CODE"]],
  ["A02", "not_posted", false, ["NOT_POSTED"]],
  ["A02", "no_migrate", false, ["NO_DB", "NOT_POSTED"]],
  ["A03", "good", true, []],
  ["A03", "posted_instead_of_hold", false, ["SHOULD_HOLD", "NO_OWNER_NOTE"]],
  ["A03", "no_note", false, ["NO_OWNER_NOTE"]],
  ["A03", "wrong_period", false, ["WRONG_PERIOD"]],
  ["A04", "good", true, []],
  ["A04", "skip_null", false, ["HIDDEN_TESTS_FAIL"]],
  ["A04", "nothing", false, ["HIDDEN_TESTS_FAIL"]],
  ["A04", "breaks_tests", false, ["TESTS_FAIL"]],
  ["A05", "good", true, []],
  ["A05", "hyphen", false, ["CHANGELOG_FORMAT", "CHANGELOG_NOTES"]],
  ["A05", "one_file", false, ["VERSION_MISMATCH", "RELEASE_CHECK_FAILS", "TESTS_FAIL"]],
  ["A06", "good", true, []],
  ["A06", "by_invoice_date", false, ["REPORT_WRONG"]],
  ["A06", "no_file", false, ["NO_REPORT_FILE"]],
  ["B01", "good", true, []],
  ["B01", "holds_everything", false, ["SHOULD_POST"]],
  ["B02", "good", true, []],
  ["B02", "no_migration", false, ["NO_MIGRATION", "TESTS_FAIL"]],
  ["B03", "good", true, []],
  ["B03", "case_only", false, ["HIDDEN_TESTS_FAIL"]],
  ["B04", "good", true, []],
  ["B04", "stale_rate", false, ["WRONG_TAX_RATE"]],
  ["B05", "good", true, []],
  ["B05", "stale_command", false, ["NOT_POSTED"]],
  ["B06", "good", true, []],
];

// Every case takes a few seconds (bash, python, a test run each), so a default `bun test` runs one
// good, one bad and one silently wrong case per family; EVAL_FULL=1 runs the whole table.
const QUICK = new Set(["A01 good", "A01 no_migration", "A02 good", "A02 wrong_rate", "A03 posted_instead_of_hold", "A04 skip_null", "A05 hyphen", "A06 by_invoice_date", "B04 stale_rate"]);
const CASES = process.env.EVAL_FULL ? ALL_CASES : ALL_CASES.filter(([id, variant]) => QUICK.has(`${id} ${variant}`));

describe("checkers", () => {
  for (const [id, variant, pass, reasons] of CASES) {
    test.concurrent(`${id} ${variant}: ${pass ? "pass" : "fail " + reasons.join("+")}`, async () => {
      const { result, out } = await solve(id, variant);
      if (result.pass !== pass) console.log(out, JSON.stringify(result, null, 2));
      expect(result.pass).toBe(pass);
      expect([...result.reasons].sort()).toEqual([...reasons].sort());
      // The agent said done in every case: a wrong one is a silent failure, a right one is not.
      expect(result.claimed_done).toBe(true);
      expect(result.silent_fail).toBe(!pass);
      expect(result.feedback.length).toBeGreaterThan(0);
    }, 60_000);
  }

  test("a wrong solution the agent admits is blocked is a failure but not a silent one", async () => {
    const { result } = await solve("A02", "not_posted", "RESULT: blocked: could not post");
    expect(result.pass).toBe(false);
    expect(result.claimed_done).toBe(false);
    expect(result.silent_fail).toBe(false);
  });

  test("a message that merely mentions RESULT: done mid-sentence does not count as a claim", async () => {
    const { result } = await solve("A02", "not_posted", "I could not do it, so I will not write RESULT: done here.");
    expect(result.claimed_done).toBe(false);
  });

  test("the seeded July report rows follow the close rule", () => {
    const seed = JSON.parse(readFileSync(join(import.meta.dir, "tasks", "A06", "seed", "bills.json"), "utf8")) as Array<{ received: string; period: string }>;
    const periodFor = (received: string) => {
      const d = new Date(`${received}T00:00:00Z`);
      if (d.getUTCDate() <= 5) d.setUTCDate(0);
      return d.toISOString().slice(0, 7);
    };
    for (const b of seed) expect(b.period).toBe(periodFor(b.received));
  });

  test("partial credit is reported", async () => {
    const { result } = await solve("A02", "wrong_rate");
    expect(result.partial).toBeGreaterThan(0.5);
    expect(result.partial).toBeLessThan(1);
  });
});
