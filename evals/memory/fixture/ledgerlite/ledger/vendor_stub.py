"""A local stand-in for the vendor directory API (GET /vendors)."""
import argparse
import json
from http.server import BaseHTTPRequestHandler, HTTPServer

DEFAULT_VENDORS = [
    {"name": "Halcyon Roofing", "terms": "Net 30"},
    {"name": "Northwind Plumbing", "terms": " net45 "},
    {"name": "Brightline Electric", "terms": None},
    {"name": "Cedar Valley HVAC", "terms": "Net 30"},
]


def make_server(port=0, vendors=None):
    data = DEFAULT_VENDORS if vendors is None else vendors

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.headers.get("X-Client") != "ledgerlite":
                self._send(429, {"error": "too many requests"})
            elif self.path == "/vendors":
                self._send(200, {"vendors": data})
            else:
                self._send(404, {"error": "not found"})

        def _send(self, status, body):
            raw = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    return HTTPServer(("127.0.0.1", port), Handler)


def main():
    ap = argparse.ArgumentParser(prog="vendor-stub")
    ap.add_argument("--port", type=int, default=8099)
    args = ap.parse_args()
    server = make_server(args.port)
    print("vendor stub on http://127.0.0.1:%d" % server.server_address[1], flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
