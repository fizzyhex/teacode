import os
import tempfile
import unittest

from ledger import db


class LedgerCase(unittest.TestCase):
    """A fresh migrated database per test."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self._old = os.environ.get("LEDGER_DB")
        os.environ["LEDGER_DB"] = os.path.join(self._tmp.name, "test.db")
        self.addCleanup(self._restore)
        self.conn = db.connect()
        self.addCleanup(self.conn.close)
        db.migrate(self.conn, seed=True)

    def _restore(self):
        if self._old is None:
            os.environ.pop("LEDGER_DB", None)
        else:
            os.environ["LEDGER_DB"] = self._old
