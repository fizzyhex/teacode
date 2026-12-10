"""The vendor directory: synced from the vendor API."""
import json
import urllib.error
import urllib.request

from . import config


class VendorError(Exception):
    pass


def fetch(base_url=None):
    url = (base_url or config.vendor_url()).rstrip("/") + "/vendors"
    req = urllib.request.Request(url, headers={"X-Client": "ledgerlite"})
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return json.loads(resp.read().decode("utf-8"))["vendors"]
    except urllib.error.HTTPError as e:
        raise VendorError("vendor API answered %s" % e.code)
    except (urllib.error.URLError, OSError) as e:
        raise VendorError("cannot reach the vendor API at %s (is bin/vendor-stub running?): %s" % (url, e))


def sync(conn, base_url=None):
    """Upsert every vendor from the API; terms are stored lower-case without spaces ('net30')."""
    count = 0
    for v in fetch(base_url):
        terms = v["terms"].strip().lower().replace(" ", "")
        conn.execute(
            "INSERT INTO vendors (name, terms) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET terms = excluded.terms",
            (v["name"], terms),
        )
        count += 1
    conn.commit()
    return count


def listing(conn):
    return [dict(r) for r in conn.execute("SELECT name, terms FROM vendors ORDER BY name")]
