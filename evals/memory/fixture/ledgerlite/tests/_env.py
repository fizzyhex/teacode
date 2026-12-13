import os

if os.environ.get("LEDGER_ENV") != "test":
    raise ImportError("cannot import name 'TEST_ENV' from 'ledger.config'")
