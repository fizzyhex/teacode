"""SQLite access and the migration runner."""
import glob
import json
import os
import re
import sqlite3

from . import config

MIGRATIONS_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "migrations")
SEED_DIR = os.path.join(config.ROOT, "seed")


def connect():
    path = config.db_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    return conn


def migration_files():
    """[(version, path)] in order. A file name starts with its number: 0004_add_thing.sql."""
    found = []
    for path in glob.glob(os.path.join(MIGRATIONS_DIR, "*.sql")):
        m = re.match(r"(\d+)_", os.path.basename(path))
        if m:
            found.append((int(m.group(1)), path))
    return sorted(found)


def migrate(conn, seed=False):
    """Apply the migrations that haven't run. Returns their file names."""
    conn.execute("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT)")
    done = set(r[0] for r in conn.execute("SELECT version FROM schema_migrations"))
    applied = []
    for version, path in migration_files():
        if version in done:
            continue
        with open(path, encoding="utf-8") as f:
            conn.executescript(f.read())
        conn.execute("INSERT INTO schema_migrations (version, name) VALUES (?, ?)", (version, os.path.basename(path)))
        applied.append(os.path.basename(path))
    conn.commit()
    if seed:
        seed_data(conn)
    return applied


def _read_seed(name):
    path = os.path.join(SEED_DIR, name)
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def seed_data(conn):
    """Vendors and a few already-posted bills, so a fresh database isn't empty."""
    from . import bills

    for v in _read_seed("vendors.json"):
        conn.execute("INSERT OR IGNORE INTO vendors (name, terms) VALUES (?, ?)", (v["name"], v.get("terms")))
    for b in _read_seed("bills.json"):
        if conn.execute("SELECT 1 FROM bills WHERE number = ?", (b["number"],)).fetchone():
            continue
        bills.insert_bill(
            conn,
            b,
            source="seed",
            tax_rate=b["tax_rate"],
            codes=[line["code"] for line in b["lines"]],
            period=b["period"],
            state=b.get("state", "posted"),
        )
    conn.commit()
