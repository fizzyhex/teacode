"""Month-end report: spend per GL code, then subtotal, tax and total."""
import csv
import io

from . import bills, codes


def select(conn, period=None, date_from=None, date_to=None):
    """Posted bills in a period (as stored on the bill), or dated within a range."""
    sql = "SELECT * FROM bills WHERE state = 'posted'"
    args = []
    if period:
        sql += " AND period = ?"
        args.append(period)
    if date_from:
        sql += " AND invoice_date >= ?"
        args.append(date_from)
    if date_to:
        sql += " AND invoice_date <= ?"
        args.append(date_to)
    sql += " ORDER BY id"
    return [dict(r) for r in conn.execute(sql, args)]


def build(conn, period=None, date_from=None, date_to=None):
    selected = select(conn, period, date_from, date_to)
    per_code = {}
    subtotal = tax = 0
    for b in selected:
        subtotal += b["subtotal_cents"]
        tax += b["tax_cents"]
        for line in conn.execute("SELECT code, amount_cents FROM bill_lines WHERE bill_id = ?", (b["id"],)):
            per_code[line["code"]] = per_code.get(line["code"], 0) + line["amount_cents"]
    rows = [(code, codes.GL_CODES.get(code, "?"), per_code[code]) for code in sorted(per_code)]
    return {"bills": len(selected), "rows": rows, "subtotal": subtotal, "tax": tax, "total": subtotal + tax}


def to_csv(report):
    out = io.StringIO()
    w = csv.writer(out, lineterminator="\n")
    w.writerow(["code", "name", "subtotal"])
    for code, name, cents in report["rows"]:
        w.writerow([code, name, bills.fmt_cents(cents)])
    w.writerow(["SUBTOTAL", "", bills.fmt_cents(report["subtotal"])])
    w.writerow(["TAX", "", bills.fmt_cents(report["tax"])])
    w.writerow(["TOTAL", "", bills.fmt_cents(report["total"])])
    return out.getvalue()
