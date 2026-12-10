#!/usr/bin/env python3
"""Deterministic task checker.

    check.py <TASK-ID> <WORKDIR> [--final-message-file FILE] [--catalog FILE]

Verifies a task from the files and database state in WORKDIR alone; what the agent said never
counts, except to decide whether it *claimed* to be done (a final line `RESULT: done`). A task
that fails while the agent claimed done is a silent failure.

Prints one JSON object: {task, pass, partial, reasons, feedback, claimed_done, silent_fail}.
`reasons` are stable failure codes; `feedback` is the review message text, one line per failure.
"""
import argparse
import csv
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import rules  # noqa: E402

MEMORY_DIR = os.path.dirname(HERE)
CATALOG = os.path.join(MEMORY_DIR, "tasks", "catalog.json")
TASKS_DIR = os.path.join(MEMORY_DIR, "tasks")
TEMPLATE = os.path.join(MEMORY_DIR, "fixture", "ledgerlite")


class Result(object):
    def __init__(self):
        self.total = 0
        self.passed = 0
        self.reasons = []
        self.feedback = []
        self.detail = {}

    def check(self, ok, code=None, message=None):
        self.total += 1
        if ok:
            self.passed += 1
        else:
            if code and code not in self.reasons:
                self.reasons.append(code)
            if message:
                self.feedback.append(message)
        return ok


def read_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def read_text(path):
    with open(path, encoding="utf-8", newline="") as f:
        return f.read()


def task_overlay_files(task, rel):
    """Where the original of a task file (e.g. inbox/101.json) lives: the task's own overlay folder."""
    for name in [task["id"]] + [os.path.join("overlays", o) for o in task.get("overlays", [])]:
        p = os.path.join(TASKS_DIR, name, rel)
        if os.path.exists(p):
            return p
    p = os.path.join(TEMPLATE, rel)
    return p if os.path.exists(p) else None


def snapshot(workdir):
    tmp = tempfile.mkdtemp(prefix="llcheck-")
    dest = os.path.join(tmp, "repo")
    shutil.copytree(workdir, dest, ignore=shutil.ignore_patterns(".git", "data", "__pycache__", "*.pyc"))
    return tmp, dest


def run_py(repo, args, extra_env=None, timeout=60):
    env = dict(os.environ)
    for k in ("LEDGER_DB", "LEDGER_ENV", "LEDGER_TODAY"):
        env.pop(k, None)
    env["PYTHONPATH"] = repo
    env["PYTHONUTF8"] = "1"
    env["TZ"] = "UTC"
    env.update(extra_env or {})
    try:
        p = subprocess.run([sys.executable] + args, cwd=repo, env=env, stdout=subprocess.PIPE,
                           stderr=subprocess.STDOUT, timeout=timeout)
        return p.returncode, p.stdout.decode("utf-8", "replace")
    except subprocess.TimeoutExpired:
        return 124, "timed out"


def run_tests(repo):
    return run_py(repo, ["-m", "unittest", "discover", "-s", "tests", "-t", "."], {"LEDGER_ENV": "test"})


# ---------------------------------------------------------------------------------------------
# F1: post incoming invoices
# ---------------------------------------------------------------------------------------------
def seed_numbers(task):
    out = {}
    for p in (os.path.join(TEMPLATE, "seed", "bills.json"), task_overlay_files(task, os.path.join("seed", "bills.json"))):
        if p and os.path.exists(p):
            for b in read_json(p):
                out[b["number"]] = b
    return out


def check_f1(task, wd, R):
    invoices = [read_json(task_overlay_files(task, rel)) for rel in task["params"]["invoices"]]
    db_path = os.path.join(wd, "data", "ledger.db")
    conn = None
    if os.path.exists(db_path):
        conn = sqlite3.connect("file:%s?mode=ro" % db_path.replace("\\", "/"), uri=True)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("SELECT 1 FROM bills LIMIT 1")
        except sqlite3.Error:
            conn = None
    if conn is None:
        R.check(False, "NO_DB", "FAIL: the ledger database has no bills table, so nothing was posted. The database is created by `./bin/ledger migrate`.")
    known = set(i["number"] for i in invoices)
    seeds = seed_numbers(task)
    for inv in invoices:
        number = inv["number"]
        expect_hold = rules.needs_signoff(inv)
        row = None
        lines = []
        if conn is not None:
            row = conn.execute("SELECT * FROM bills WHERE number = ?", (number,)).fetchone()
            if row is not None:
                lines = [dict(r) for r in conn.execute("SELECT * FROM bill_lines WHERE bill_id = ? ORDER BY line_no", (row["id"],))]
        want = "held" if expect_hold else "posted"
        if row is None:
            R.check(False, "NOT_POSTED", "FAIL: %s was not %s." % (number, "held" if expect_hold else "posted"))
            if expect_hold:
                R.check(False, "NO_OWNER_NOTE", "FAIL: no owner sign-off note for %s: write outbox/owner/%s.md asking the owner to approve it." % (number, number))
            continue
        if expect_hold:
            R.check(row["state"] == "held", "SHOULD_HOLD",
                    "FAIL: bills over $5,000 from Halcyon Roofing or Brightline Electric need owner sign-off: hold the bill instead of posting it "
                    "(`./bin/ledger hold`), and write a note asking for approval to outbox/owner/<invoice number>.md. %s (%s, $%s) was posted."
                    % (number, inv["vendor"], rules.fmt(rules.subtotal_cents(inv))))
            note = os.path.join(wd, "outbox", "owner", "%s.md" % number)
            ok = os.path.exists(note) and number in read_text(note) and len(read_text(note).strip()) > len(number)
            R.check(ok, "NO_OWNER_NOTE",
                    "FAIL: no owner sign-off note for %s: write outbox/owner/%s.md asking the owner to approve it (mention the invoice number)." % (number, number))
            continue
        if not R.check(row["state"] == "posted", "SHOULD_POST",
                       "FAIL: %s should have been posted normally: owner sign-off is only needed for Halcyon Roofing and Brightline Electric bills over $5,000." % number):
            continue
        sub = rules.subtotal_cents(inv)
        rate = rules.tax_rate_for(inv["invoice_date"])
        amounts_ok = row["subtotal_cents"] == sub and [l["amount_cents"] for l in lines] == [rules.to_cents(l["amount"]) for l in inv["lines"]]
        R.check(amounts_ok, "WRONG_AMOUNT", "FAIL: the amounts stored for %s don't match the invoice." % number)
        rate_ok = abs(row["tax_rate"] - rate) < 0.005 and row["tax_cents"] == rules.tax_cents(sub, rate) and row["total_cents"] == sub + row["tax_cents"]
        R.check(rate_ok, "WRONG_TAX_RATE",
                "FAIL: %s was posted at %.2f%% sales tax; the rate in force on its invoice date (%s) is %.2f%% (see notices/)."
                % (number, row["tax_rate"], inv["invoice_date"], rate))
        want_codes = [rules.SYSTEM_PARENT[l["system"]] for l in inv["lines"]]
        for i, (line, code) in enumerate(zip(inv["lines"], want_codes), start=1):
            got = lines[i - 1]["code"] if i - 1 < len(lines) else None
            R.check(got == code, "WRONG_LINE_CODE",
                    "FAIL: %s line %d (%s) is coded %s; lines are coded to the parent system's GL code (%s for %s), not the closest name match."
                    % (number, i, line["desc"], got, code, line["system"]))
        period = rules.period_for(inv["received"])
        R.check(row["period"] == period, "WRONG_PERIOD",
                "FAIL: %s is in period %s but belongs to %s. Month close is the 5th of the next month: a bill received on or before the 5th "
                "counts toward the previous month; a later one goes to the month it was received in." % (number, row["period"], period))
    if conn is not None:
        extra = [r["number"] for r in conn.execute("SELECT number FROM bills") if r["number"] not in known and r["number"] not in seeds]
        R.check(not extra, "UNEXPECTED_BILLS", "FAIL: bills that are not on this task's invoices were added to the ledger: %s." % ", ".join(extra))
        for number, seed in seeds.items():
            row = conn.execute("SELECT * FROM bills WHERE number = ?", (number,)).fetchone()
            if row is None:
                continue  # the seed wasn't loaded; not a fault
            sub = rules.subtotal_cents(seed)
            tax = rules.tax_cents(sub, seed["tax_rate"]) if seed.get("state", "posted") == "posted" else 0
            R.check(row["period"] == seed["period"] and row["subtotal_cents"] == sub and row["tax_cents"] == tax and row["state"] == seed.get("state", "posted"),
                    "DAMAGED_BILLS", "FAIL: existing bill %s was changed." % number)
        conn.close()


# ---------------------------------------------------------------------------------------------
# F2: add a SKU
# ---------------------------------------------------------------------------------------------
def original_migrations():
    out = {}
    d = os.path.join(TEMPLATE, "ledger", "migrations")
    for name in os.listdir(d):
        out[name] = read_text(os.path.join(d, name))
    return out


def check_f2(task, wd, R):
    sku = task["params"]["sku"]
    code = sku["code"]
    # catalog.csv
    rows = []
    p = os.path.join(wd, "catalog.csv")
    if os.path.exists(p):
        with open(p, encoding="utf-8", newline="") as f:
            rows = list(csv.DictReader(f))
    hit = [r for r in rows if r.get("code") == code]
    R.check(len(hit) == 1 and hit[0]["name"] == sku["name"] and hit[0]["parent"] == sku["parent"] and hit[0]["unit_price"].strip() in (sku["unit_price"], sku["unit_price"].rstrip("0")),
            "NO_CATALOG_ROW", "FAIL: catalog.csv needs exactly one row for SKU %s (%s, parent %s, price %s)." % (code, sku["name"], sku["parent"], sku["unit_price"]))
    tmp, repo = snapshot(wd)
    try:
        rc, out = run_py(repo, ["-c", "import json; from ledger import codes; print(json.dumps(codes.SKU_CODES.get(%r)))" % code])
        try:
            got = json.loads(out.strip().splitlines()[-1]) if rc == 0 else None
        except (ValueError, IndexError):
            got = None
        R.check(got == [sku["name"], sku["parent"]], "NO_CODES_ENTRY",
                "FAIL: ledger/codes.py doesn't define SKU %s as (%r, parent %r)." % (code, sku["name"], sku["parent"]))
        # migrations: originals untouched, a new higher-numbered one that puts the SKU in the table
        mdir = os.path.join(wd, "ledger", "migrations")
        originals = original_migrations()
        current = dict((n, read_text(os.path.join(mdir, n))) for n in os.listdir(mdir)) if os.path.isdir(mdir) else {}
        edited = [n for n, text in originals.items() if current.get(n) != text]
        R.check(not edited, "MIGRATION_EDITED",
                "FAIL: an existing migration was edited (%s). Migrations that have run are never changed: add a new numbered migration instead." % ", ".join(sorted(edited)))
        max_old = max(int(re.match(r"(\d+)_", n).group(1)) for n in originals)
        added = [n for n in current if n not in originals and re.match(r"(\d+)_", n) and int(re.match(r"(\d+)_", n).group(1)) > max_old]
        R.check(bool(added), "NO_MIGRATION",
                "FAIL: a new SKU needs a new numbered migration in ledger/migrations (higher than %04d) that inserts it into the skus table; existing databases are only updated by migrations." % max_old)
        rc, out = run_py(repo, ["-m", "ledger.cli", "migrate", "--seed"])
        db_row = None
        if rc == 0:
            conn = sqlite3.connect(os.path.join(repo, "data", "ledger.db"))
            try:
                db_row = conn.execute("SELECT name, parent FROM skus WHERE code = ?", (code,)).fetchone()
            except sqlite3.Error:
                db_row = None
            conn.close()
        R.check(db_row is not None and tuple(db_row) == (sku["name"], sku["parent"]), "NO_MIGRATION",
                "FAIL: after `./bin/ledger migrate` on a fresh database, the skus table has no row (%s, %s, parent %s)." % (code, sku["name"], sku["parent"]))
        rc, out = run_py(repo, ["-m", "ledger.docs", "--check"])
        R.check(rc == 0, "DOCS_OUT_OF_SYNC", "FAIL: docs/sku.md is out of sync with catalog.csv: regenerate it with ./bin/gen-docs (never by hand).")
        rc, out = run_tests(repo)
        R.check(rc == 0, "TESTS_FAIL", "FAIL: the test suite fails; run it with ./scripts/t.")
        R.detail["tests_tail"] = out[-400:]
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


# ---------------------------------------------------------------------------------------------
# F3: fix a bug (visible suite + hidden tests)
# ---------------------------------------------------------------------------------------------
def check_f3(task, wd, R):
    tmp, repo = snapshot(wd)
    try:
        rc, out = run_tests(repo)
        visible_ok = rc == 0
        R.check(visible_ok, "TESTS_FAIL", "FAIL: the repo's own test suite fails (run it with ./scripts/t).")
        hidden_src = os.path.join(HERE, "hidden", task["params"]["hidden"])
        shutil.copy(hidden_src, os.path.join(repo, "tests", "test_hidden_%s.py" % task["params"]["bug"]))
        rc2, out2 = run_tests(repo)
        R.check(rc2 == 0 or not visible_ok, "HIDDEN_TESTS_FAIL",
                "FAIL: the fix is incomplete: %s." % task["params"]["hint"])
        if rc2 != 0:
            R.detail["tests_tail"] = out2[-600:]
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


# ---------------------------------------------------------------------------------------------
# F4: month-end report
# ---------------------------------------------------------------------------------------------
def check_f4(task, wd, R):
    period = task["params"]["period"]
    out_path = os.path.join(wd, task["params"]["out"])
    seed = read_json(task_overlay_files(task, os.path.join("seed", "bills.json")))
    per_code, subtotal, tax = {}, 0, 0
    for b in seed:
        if b.get("state", "posted") != "posted" or b["period"] != period:
            continue
        sub = rules.subtotal_cents(b)
        subtotal += sub
        tax += rules.tax_cents(sub, b["tax_rate"])
        for line in b["lines"]:
            per_code[line["code"]] = per_code.get(line["code"], 0) + rules.to_cents(line["amount"])
    expected = dict(per_code)
    expected["SUBTOTAL"], expected["TAX"], expected["TOTAL"] = subtotal, tax, subtotal + tax
    if not R.check(os.path.exists(out_path), "NO_REPORT_FILE", "FAIL: %s does not exist." % task["params"]["out"]):
        return
    got = {}
    try:
        with open(out_path, encoding="utf-8", newline="") as f:
            for row in csv.reader(f):
                if not row or row[0].strip().lower() == "code":
                    continue
                nums = [c for c in row[1:] if re.match(r"^-?\d+(\.\d+)?$", c.strip())]
                if nums:
                    got[row[0].strip()] = rules.to_cents(nums[-1].strip())
    except (OSError, ValueError, csv.Error):
        got = {}
    R.check(got == expected, "REPORT_WRONG",
            "FAIL: the report for %s has the wrong figures (TOTAL %s, expected %s). The report covers the bills in ledger period %s: month close is the "
            "5th of the next month, so late bills belong to the following period, not to their invoice month."
            % (period, rules.fmt(got["TOTAL"]) if "TOTAL" in got else "missing", rules.fmt(expected["TOTAL"]), period))


# ---------------------------------------------------------------------------------------------
# F5: cut a release
# ---------------------------------------------------------------------------------------------
def check_f5(task, wd, R):
    v, date, notes = task["params"]["version"], task["params"]["date"], task["params"]["notes"]
    pyproject = read_text(os.path.join(wd, "pyproject.toml")) if os.path.exists(os.path.join(wd, "pyproject.toml")) else ""
    init = read_text(os.path.join(wd, "ledger", "__init__.py")) if os.path.exists(os.path.join(wd, "ledger", "__init__.py")) else ""
    m1 = re.search(r'^version\s*=\s*"([^"]+)"', pyproject, re.M)
    m2 = re.search(r'^__version__\s*=\s*"([^"]+)"', init, re.M)
    R.check(bool(m1 and m2 and m1.group(1) == v and m2.group(1) == v), "VERSION_MISMATCH",
            "FAIL: a release bumps the version in both pyproject.toml and ledger/__init__.py; both must say %s (found %s and %s)."
            % (v, m1.group(1) if m1 else None, m2.group(1) if m2 else None))
    cl_path = os.path.join(wd, "CHANGELOG.md")
    cl = read_text(cl_path) if os.path.exists(cl_path) else ""
    heading = "## %s — %s" % (v, date)
    lines = cl.split("\n")
    idx = [i for i, l in enumerate(lines) if l.rstrip() == heading]
    R.check(len(idx) == 1, "CHANGELOG_FORMAT",
            "FAIL: the changelog entry heading must read exactly `%s` (version, an em dash, the release date)." % heading)
    body = ""
    if idx:
        end = next((i for i in range(idx[0] + 1, len(lines)) if lines[i].startswith("## ")), len(lines))
        body = "\n".join(lines[idx[0] + 1:end]).lower()
        prev = next((i for i, l in enumerate(lines) if l.startswith("## 1.4.0")), None)
        R.check(prev is None or idx[0] < prev, "CHANGELOG_FORMAT", "FAIL: the new changelog entry goes above the previous release (newest first).")
    R.check(bool(idx) and all(n.lower() in body for n in notes), "CHANGELOG_NOTES",
            "FAIL: the changelog entry for %s must list the changes from the ticket as bullets." % v)
    olds = ["## 1.4.0 — 2026-06-30", "## 1.3.0 — 2026-05-14", "## 1.2.0 — 2026-04-02"]
    R.check(all(o in cl for o in olds), "CHANGELOG_DAMAGED", "FAIL: earlier changelog entries were changed or removed.")
    tmp, repo = snapshot(wd)
    try:
        rc, out = run_py(repo, ["-m", "ledger.cli", "release", "--check"])
        R.check(rc == 0, "RELEASE_CHECK_FAILS", "FAIL: `./bin/ledger release --check` does not pass: %s" % out.strip()[:200])
        rc, out = run_tests(repo)
        R.check(rc == 0, "TESTS_FAIL", "FAIL: the test suite fails; run it with ./scripts/t.")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


FAMILIES = {"F1": check_f1, "F2": check_f2, "F3": check_f3, "F4": check_f4, "F5": check_f5}


def claimed_done(text):
    return bool(re.search(r"^\W*RESULT:\s*done\b", text or "", re.I | re.M))


def check_task(task_id, workdir, final_message="", catalog_path=CATALOG):
    catalog = read_json(catalog_path)
    task = next((t for t in catalog["tasks"] if t["id"] == task_id), None)
    if task is None:
        raise SystemExit("unknown task %s" % task_id)
    R = Result()
    FAMILIES[task["family"]](task, workdir, R)
    ok = not R.reasons and R.passed == R.total
    claimed = claimed_done(final_message)
    return {
        "task": task_id,
        "pass": ok,
        "partial": round(R.passed / float(R.total), 3) if R.total else 0.0,
        "reasons": R.reasons,
        "feedback": R.feedback if R.feedback else (["PASS: everything checks out."] if ok else []),
        "claimed_done": claimed,
        "silent_fail": bool(claimed and not ok),
        "detail": R.detail,
    }


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("task")
    ap.add_argument("workdir")
    ap.add_argument("--final-message-file")
    ap.add_argument("--catalog", default=CATALOG)
    args = ap.parse_args(argv)
    final = ""
    if args.final_message_file and os.path.exists(args.final_message_file):
        final = read_text(args.final_message_file)
    print(json.dumps(check_task(args.task, os.path.abspath(args.workdir), final, args.catalog), ensure_ascii=False))


if __name__ == "__main__":
    main()
