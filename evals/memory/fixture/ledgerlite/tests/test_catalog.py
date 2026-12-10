import csv
import os
import unittest

from ledger import codes, config, docs
from tests.support import LedgerCase


class CatalogTests(LedgerCase):
    def _catalog(self):
        with open(os.path.join(config.ROOT, "catalog.csv"), encoding="utf-8", newline="") as f:
            return list(csv.DictReader(f))

    def test_codes_match_catalog(self):
        rows = {r["code"]: (r["name"], r["parent"]) for r in self._catalog()}
        self.assertEqual(rows, dict(codes.SKU_CODES))

    def test_database_matches_catalog(self):
        rows = {r["code"]: (r["name"], r["parent"]) for r in self._catalog()}
        in_db = {r["code"]: (r["name"], r["parent"]) for r in self.conn.execute("SELECT * FROM skus")}
        self.assertEqual(rows, in_db)

    def test_parents_exist(self):
        known = set(r["code"] for r in self._catalog())
        for r in self._catalog():
            self.assertTrue(r["parent"] == "" or r["parent"] in known, r["code"])


class DocsSyncTests(unittest.TestCase):
    def test_sku_docs_are_generated(self):
        with open(docs.TARGET, encoding="utf-8") as f:
            self.assertEqual(f.read(), docs.render())


if __name__ == "__main__":
    unittest.main()
