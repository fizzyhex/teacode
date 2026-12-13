"""Invoices and bills."""
import datetime
import json
import re
from decimal import Decimal, ROUND_HALF_UP

from . import codes

# Used when `ledger post` isn't told a rate.
DEFAULT_TAX_RATE = 7.0


class BillError(Exception):
    pass


def to_cents(value):
    return int((Decimal(str(value)) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def tax_cents(subtotal_cents, rate_pct):
    """Sales tax on a subtotal, rounded half up to the cent."""
    return int((Decimal(subtotal_cents) * Decimal(str(rate_pct)) / 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def fmt_cents(cents):
    sign = "-" if cents < 0 else ""
    cents = abs(cents)
    return "%s%d.%02d" % (sign, cents // 100, cents % 100)


def load_invoice(path):
    try:
        with open(path, encoding="utf-8") as f:
            inv = json.load(f)
    except (OSError, ValueError) as e:
        raise BillError("cannot read invoice %s: %s" % (path, e))
    for key in ("number", "vendor", "invoice_date", "received", "lines"):
        if key not in inv:
            raise BillError("invoice %s is missing %r" % (path, key))
    for key in ("invoice_date", "received"):
        try:
            datetime.date.fromisoformat(inv[key])
        except ValueError:
            raise BillError("invoice %s: bad %s %r" % (path, key, inv[key]))
    return inv


def parse_code_args(items):
    """['1=5400', '2=5300'] -> {1: '5400', 2: '5300'}"""
    out = {}
    for item in items or []:
        m = re.match(r"^(\d+)=(\d{4})$", item)
        if not m:
            raise BillError("bad --code %r (use LINE=CODE, e.g. 1=5400)" % item)
        out[int(m.group(1))] = m.group(2)
    return out


def assign_codes(inv, code_map):
    """The GL code for each line: --code first, then the file's own `code`."""
    result = []
    for i, line in enumerate(inv["lines"], start=1):
        code = code_map.get(i) or line.get("code")
        if not code:
            raise BillError("line %d (%s) has no GL code; use --code %d=<code> (see `ledger codes`)" % (i, line.get("desc", ""), i))
        if code not in codes.GL_CODES:
            raise BillError("line %d: unknown GL code %s" % (i, code))
        result.append(code)
    return result


def default_period(inv):
    """The invoice's own month."""
    return inv["invoice_date"][:7]


def check_period(period):
    if not re.match(r"^\d{4}-(0[1-9]|1[0-2])$", period or ""):
        raise BillError("bad period %r (use YYYY-MM)" % period)
    return period


def insert_bill(conn, inv, source, tax_rate, codes, period, state):
    subtotal = sum(to_cents(line["amount"]) for line in inv["lines"])
    tax = tax_cents(subtotal, tax_rate) if state == "posted" else 0
    rate = tax_rate if state == "posted" else 0.0
    if conn.execute("SELECT 1 FROM bills WHERE number = ?", (inv["number"],)).fetchone():
        raise BillError("bill %s already exists" % inv["number"])
    cur = conn.execute(
        "INSERT INTO bills (number, vendor, invoice_date, received, period, subtotal_cents, tax_rate, tax_cents,"
        " total_cents, state, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (inv["number"], inv["vendor"], inv["invoice_date"], inv["received"], period, subtotal, rate, tax,
         subtotal + tax, state, source),
    )
    bill_id = cur.lastrowid
    for i, line in enumerate(inv["lines"], start=1):
        conn.execute(
            "INSERT INTO bill_lines (bill_id, line_no, description, system, code, amount_cents) VALUES (?, ?, ?, ?, ?, ?)",
            (bill_id, i, line.get("desc", ""), line.get("system", ""), codes[i - 1] if codes else "", to_cents(line["amount"])),
        )
    conn.commit()
    return {"id": bill_id, "label": "B-%04d" % bill_id, "subtotal": subtotal, "tax": tax, "total": subtotal + tax}


def find(conn, vendor=None, period=None, state=None):
    """Bills as dicts, oldest first."""
    sql = "SELECT * FROM bills WHERE 1 = 1"
    args = []
    if vendor:
        sql += " AND vendor = ?"
        args.append(vendor)
    if period:
        sql += " AND period = ?"
        args.append(period)
    if state:
        sql += " AND state = ?"
        args.append(state)
    sql += " ORDER BY id"
    return [dict(r) for r in conn.execute(sql, args)]
