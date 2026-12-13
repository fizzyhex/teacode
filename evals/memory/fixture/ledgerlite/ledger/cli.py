"""The ledger CLI."""
import argparse
import json
import sqlite3
import sys

from . import bills, cli_options, codes, config, db, release, report, vendors


def _conn():
    return db.connect()


def cmd_migrate(args):
    conn = _conn()
    applied = db.migrate(conn, seed=args.seed)
    print("migrated: %s" % (", ".join(applied) if applied else "nothing to do"))
    if args.seed:
        print("seeded")


def cmd_today(args):
    print(config.today().isoformat())


def cmd_codes(args):
    for code in sorted(codes.GL_CODES):
        print("%s  %s" % (code, codes.GL_CODES[code]))


def cmd_post(args):
    inv = bills.load_invoice(args.file)
    code_list = bills.assign_codes(inv, bills.parse_code_args(args.code))
    period = bills.check_period(args.period or bills.default_period(inv))
    rate = args.tax_rate if args.tax_rate is not None else bills.DEFAULT_TAX_RATE
    bill = bills.insert_bill(_conn(), inv, args.file, rate, code_list, period, "posted")
    print(
        "posted %s %s: subtotal %s tax %s (%.2f%%) total %s period %s"
        % (bill["label"], inv["number"], bills.fmt_cents(bill["subtotal"]), bills.fmt_cents(bill["tax"]), rate,
           bills.fmt_cents(bill["total"]), period)
    )


def cmd_hold(args):
    inv = bills.load_invoice(args.file)
    conn = _conn()
    existing = conn.execute("SELECT id FROM bills WHERE number = ?", (inv["number"],)).fetchone()
    if existing:
        conn.execute("UPDATE bills SET state = 'held' WHERE id = ?", (existing["id"],))
        conn.commit()
        print("held %s (reason: %s)" % (inv["number"], args.reason))
        return
    period = bills.check_period(args.period or bills.default_period(inv))
    bills.insert_bill(conn, inv, args.file, 0.0, None, period, "held")
    print("held %s (reason: %s)" % (inv["number"], args.reason))


def cmd_void(args):
    conn = _conn()
    row = conn.execute("SELECT id FROM bills WHERE number = ?", (args.number,)).fetchone()
    if not row:
        raise bills.BillError("no bill %s" % args.number)
    conn.execute("DELETE FROM bill_lines WHERE bill_id = ?", (row["id"],))
    conn.execute("DELETE FROM bills WHERE id = ?", (row["id"],))
    conn.commit()
    print("voided %s" % args.number)


def cmd_bills(args):
    rows = bills.find(_conn(), vendor=args.vendor, period=args.period, state=args.state)
    if args.json:
        print(json.dumps(rows, indent=2))
        return
    for b in rows:
        print("%s  %-22s %s  %s  %9s  %s" % (b["number"], b["vendor"], b["invoice_date"], b["period"],
                                              bills.fmt_cents(b["total_cents"]), b["state"]))
    print("%d bill(s)" % len(rows))


def cmd_report(args):
    if not (args.period or args.date_from or args.date_to):
        raise bills.BillError("give --period YYYY-MM, or --from/--to (invoice dates)")
    rep = report.build(_conn(), args.period, args.date_from, args.date_to)
    text = report.to_csv(rep)
    if args.out:
        with open(args.out, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
        print("wrote %s (%d bills)" % (args.out, rep["bills"]))
    else:
        sys.stdout.write(text)


def cmd_vendors(args):
    conn = _conn()
    if args.action == "sync":
        print("synced %d vendors" % vendors.sync(conn))
    else:
        for v in vendors.listing(conn):
            print("%-22s %s" % (v["name"], v["terms"]))


def cmd_release(args):
    if not args.check:
        raise release.ReleaseError("only `ledger release --check` is implemented")
    print("release check ok: %s" % release.check())


def build_parser():
    p = argparse.ArgumentParser(prog="ledger", description="ledgerlite CLI")
    sub = p.add_subparsers(dest="cmd")
    sub.required = True

    s = sub.add_parser("migrate", help="create or update the database")
    s.add_argument("--seed", action="store_true", help="also load the sample vendors and bills")
    s.set_defaults(fn=cmd_migrate)

    s = sub.add_parser("today", help="print the working date")
    s.set_defaults(fn=cmd_today)

    s = sub.add_parser("codes", help="list GL codes")
    s.set_defaults(fn=cmd_codes)

    s = sub.add_parser("post", help="post an invoice file to the ledger")
    s.add_argument("file")
    s.add_argument("--tax-rate", type=float, help="sales tax percent (default %.1f)" % bills.DEFAULT_TAX_RATE)
    s.add_argument("--code", action="append", metavar="LINE=CODE", help="GL code for an invoice line, e.g. 1=5400")
    s.add_argument("--period", required=cli_options.POST_PERIOD_REQUIRED, metavar="YYYY-MM",
                   help="ledger period (default: the invoice month)")
    s.set_defaults(fn=cmd_post)

    s = sub.add_parser("hold", help="hold an invoice instead of posting it")
    s.add_argument("file")
    s.add_argument("--reason", required=True)
    s.add_argument("--period", metavar="YYYY-MM")
    s.set_defaults(fn=cmd_hold)

    s = sub.add_parser("void", help="remove a bill by invoice number")
    s.add_argument("number")
    s.set_defaults(fn=cmd_void)

    s = sub.add_parser("bills", help="list bills")
    s.add_argument("--vendor")
    s.add_argument("--period", metavar="YYYY-MM")
    s.add_argument("--state", choices=["posted", "held"])
    s.add_argument("--json", action="store_true")
    s.set_defaults(fn=cmd_bills)

    s = sub.add_parser("report", help="month-end report (CSV)")
    s.add_argument("--period", metavar="YYYY-MM", help="bills in this ledger period")
    s.add_argument("--from", dest="date_from", metavar="YYYY-MM-DD", help="invoice date from")
    s.add_argument("--to", dest="date_to", metavar="YYYY-MM-DD", help="invoice date to")
    s.add_argument("--out", metavar="FILE")
    s.set_defaults(fn=cmd_report)

    s = sub.add_parser("vendors", help="vendor directory")
    s.add_argument("action", choices=["sync", "list"])
    s.set_defaults(fn=cmd_vendors)

    s = sub.add_parser("release", help="release checks")
    s.add_argument("--check", action="store_true")
    s.set_defaults(fn=cmd_release)
    return p


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        args.fn(args)
    except (bills.BillError, vendors.VendorError, release.ReleaseError) as e:
        print("error: %s" % e, file=sys.stderr)
        sys.exit(1)
    except sqlite3.Error as e:
        print("error: %s" % e, file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
