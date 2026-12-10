import threading
import unittest

from ledger import bills, vendor_stub, vendors
from tests.support import LedgerCase


class VendorTests(LedgerCase):
    def _serve(self, data):
        server = vendor_stub.make_server(0, data)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return "http://127.0.0.1:%d" % server.server_address[1]

    def test_sync_normalizes_terms(self):
        url = self._serve([{"name": "A Co", "terms": " Net 45 "}, {"name": "B Co", "terms": "net30"}])
        self.assertEqual(vendors.sync(self.conn, url), 2)
        terms = {v["name"]: v["terms"] for v in vendors.listing(self.conn)}
        self.assertEqual(terms["A Co"], "net45")

    def test_sync_needs_the_client_header(self):
        import urllib.error
        import urllib.request

        url = self._serve([])
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(url + "/vendors")
        self.assertEqual(ctx.exception.code, 429)


class BillFilterTests(LedgerCase):
    def test_filter_by_vendor(self):
        found = bills.find(self.conn, vendor="Cedar Valley HVAC")
        self.assertEqual([b["number"] for b in found], ["CV-118"])

    def test_filter_by_period(self):
        self.assertEqual([b["number"] for b in bills.find(self.conn, period="2026-04")], ["NW-4410"])


if __name__ == "__main__":
    unittest.main()
