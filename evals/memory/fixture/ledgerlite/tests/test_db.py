import re
import unittest

from ledger import db
from tests.support import LedgerCase


class MigrationTests(LedgerCase):
    def test_tables_exist(self):
        names = set(r[0] for r in self.conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'"))
        self.assertTrue({"vendors", "bills", "bill_lines", "skus"} <= names)

    def test_migrate_is_idempotent(self):
        self.assertEqual(db.migrate(self.conn), [])

    def test_migration_numbers_are_unique(self):
        numbers = [v for v, _ in db.migration_files()]
        self.assertEqual(len(numbers), len(set(numbers)))

    def test_migration_names(self):
        for _, path in db.migration_files():
            self.assertTrue(re.match(r"^\d{4}_[a-z0-9_]+\.sql$", path.replace("\\", "/").split("/")[-1]))


if __name__ == "__main__":
    unittest.main()
