import unittest

from ledger import report
from tests.support import LedgerCase


class ReportTests(LedgerCase):
    def test_period_report(self):
        rep = report.build(self.conn, period="2026-05")
        self.assertEqual(rep["bills"], 1)
        self.assertEqual(rep["rows"], [("5400", "HVAC systems", 21500)])
        self.assertEqual(rep["total"], 23220)

    def test_csv_shape(self):
        text = report.to_csv(report.build(self.conn, period="2026-04"))
        self.assertTrue(text.startswith("code,name,subtotal\n"))
        self.assertTrue(text.rstrip().endswith("TOTAL,,86.40"))


if __name__ == "__main__":
    unittest.main()
