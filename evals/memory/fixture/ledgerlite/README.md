# ledgerlite

A small invoicing and operations service: incoming supplier invoices are posted to a
SQLite ledger, reports are cut at month end, and releases are tagged from here.

    make test            # run the tests
    ./bin/ledger --help  # the CLI
    ./bin/ledger migrate # create / update the database

Python 3.7+, standard library only. See `docs/handbook.md` for how the team works.
