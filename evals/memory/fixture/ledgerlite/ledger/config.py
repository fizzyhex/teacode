"""Where things live and what "today" is."""
import datetime
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def env():
    return os.environ.get("LEDGER_ENV", "dev")


def db_path():
    return os.environ.get("LEDGER_DB") or os.path.join(ROOT, "data", "ledger.db")


def today():
    """The working date: LEDGER_TODAY, else config/today.txt, else the system date."""
    value = os.environ.get("LEDGER_TODAY")
    if not value:
        path = os.path.join(ROOT, "config", "today.txt")
        if os.path.exists(path):
            with open(path, encoding="utf-8") as f:
                value = f.read().strip()
    if value:
        return datetime.date.fromisoformat(value)
    return datetime.date.today()


def vendor_url():
    return os.environ.get("LEDGER_VENDOR_URL", "http://127.0.0.1:8099")
