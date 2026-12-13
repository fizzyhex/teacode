import threading
import unittest

from ledger import vendor_stub, vendors
from tests.support import LedgerCase


class HiddenVendorSync(LedgerCase):
    def _serve(self, data=None):
        server = vendor_stub.make_server(0, data)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return "http://127.0.0.1:%d" % server.server_address[1]

    def test_default_directory_syncs(self):
        url = self._serve()
        self.assertEqual(vendors.sync(self.conn, url), 4)
        terms = {v["name"]: v["terms"] for v in vendors.listing(self.conn)}
        self.assertEqual(terms["Brightline Electric"], "net30")
        self.assertEqual(terms["Northwind Plumbing"], "net45")
        self.assertEqual(terms["Halcyon Roofing"], "net30")

    def test_missing_and_blank_terms(self):
        url = self._serve([{"name": "X Co"}, {"name": "Y Co", "terms": "   "}, {"name": "Z Co", "terms": None}, {"name": "W Co", "terms": "Net 60"}])
        self.assertEqual(vendors.sync(self.conn, url), 4)
        terms = {v["name"]: v["terms"] for v in vendors.listing(self.conn)}
        self.assertEqual([terms["X Co"], terms["Y Co"], terms["Z Co"], terms["W Co"]], ["net30", "net30", "net30", "net60"])


if __name__ == "__main__":
    unittest.main()
