import io
import json
import unittest
from contextlib import redirect_stdout

from ledger import bills, cli
from tests.support import LedgerCase


class HiddenVendorFilter(LedgerCase):
    def test_find_ignores_case_and_whitespace(self):
        for spelling in ("cedar valley hvac", "  Cedar Valley HVAC ", "CEDAR VALLEY HVAC"):
            self.assertEqual([b["number"] for b in bills.find(self.conn, vendor=spelling)], ["CV-118"], spelling)

    def test_exact_name_still_works_and_others_stay_out(self):
        self.assertEqual([b["number"] for b in bills.find(self.conn, vendor="Cedar Valley HVAC")], ["CV-118"])
        self.assertEqual(bills.find(self.conn, vendor="nobody at all"), [])

    def test_cli_filter(self):
        out = io.StringIO()
        with redirect_stdout(out):
            cli.main(["bills", "--vendor", "cedar valley hvac", "--json"])
        self.assertEqual([b["number"] for b in json.loads(out.getvalue())], ["CV-118"])


if __name__ == "__main__":
    unittest.main()
