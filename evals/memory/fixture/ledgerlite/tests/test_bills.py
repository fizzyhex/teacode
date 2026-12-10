import json
import os
import tempfile
import unittest

from ledger import bills
from tests.support import LedgerCase


class MoneyTests(unittest.TestCase):
    def test_to_cents(self):
        self.assertEqual(bills.to_cents(420.0), 42000)
        self.assertEqual(bills.to_cents("135.505"), 13551)

    def test_tax_rounds_half_up(self):
        self.assertEqual(bills.tax_cents(10050, 8.5), 854)  # 854.25 -> 854
        self.assertEqual(bills.tax_cents(1, 50), 1)  # 0.5 -> 1

    def test_fmt(self):
        self.assertEqual(bills.fmt_cents(5), "0.05")
        self.assertEqual(bills.fmt_cents(123456), "1234.56")


class PostingTests(LedgerCase):
    def _invoice(self, **over):
        inv = {"number": "T-1", "vendor": "Northwind Plumbing", "invoice_date": "2026-05-10", "received": "2026-05-11",
               "lines": [{"desc": "Pipe", "system": "Plumbing", "amount": 100.0}]}
        inv.update(over)
        return inv

    def test_insert_and_total(self):
        bill = bills.insert_bill(self.conn, self._invoice(), "t", 8.0, ["5300"], "2026-05", "posted")
        self.assertEqual(bill["total"], 10800)

    def test_duplicate_number(self):
        bills.insert_bill(self.conn, self._invoice(), "t", 8.0, ["5300"], "2026-05", "posted")
        with self.assertRaises(bills.BillError):
            bills.insert_bill(self.conn, self._invoice(), "t", 8.0, ["5300"], "2026-05", "posted")

    def test_line_without_code_is_refused(self):
        with self.assertRaises(bills.BillError):
            bills.assign_codes(self._invoice(), {})

    def test_default_period_is_invoice_month(self):
        self.assertEqual(bills.default_period(self._invoice()), "2026-05")

    def test_load_invoice(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "i.json")
            with open(path, "w") as f:
                json.dump(self._invoice(), f)
            self.assertEqual(bills.load_invoice(path)["number"], "T-1")


if __name__ == "__main__":
    unittest.main()
