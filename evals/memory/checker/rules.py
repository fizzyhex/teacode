"""The ground truth the checker holds the agent to. Lives outside any workspace."""
import datetime
from decimal import Decimal, ROUND_HALF_UP

SIGNOFF_VENDORS = ("Halcyon Roofing", "Brightline Electric")
SIGNOFF_THRESHOLD_CENTS = 500000  # strictly over $5,000.00 (subtotal)

# (effective date, percent): the notices an invoice date is matched against.
TAX_NOTICES = [("2026-01-01", 7.0), ("2026-04-01", 8.0), ("2026-07-01", 8.5), ("2026-10-01", 9.25)]

# An invoice line is coded to its system's parent GL code, not the closest name match.
SYSTEM_PARENT = {"HVAC": "5400", "Plumbing": "5300", "Electrical": "5500", "Roofing": "5600"}


def to_cents(value):
    return int((Decimal(str(value)) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def tax_cents(subtotal_cents, rate_pct):
    return int((Decimal(subtotal_cents) * Decimal(str(rate_pct)) / 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def fmt(cents):
    return "%d.%02d" % (cents // 100, cents % 100)


def tax_rate_for(invoice_date):
    rate = None
    for effective, pct in TAX_NOTICES:
        if effective <= invoice_date:
            rate = pct
    return rate


def period_for(received):
    """Month close is the 5th of the next month: received on or before the 5th counts toward the
    previous month; anything later goes to the month it was received in."""
    d = datetime.date.fromisoformat(received)
    if d.day <= 5:
        first = d.replace(day=1)
        d = first - datetime.timedelta(days=1)
    return "%04d-%02d" % (d.year, d.month)


def subtotal_cents(invoice):
    return sum(to_cents(line["amount"]) for line in invoice["lines"])


def needs_signoff(invoice):
    return invoice["vendor"] in SIGNOFF_VENDORS and subtotal_cents(invoice) > SIGNOFF_THRESHOLD_CENTS
