"""Switches for how the CLI behaves; kept apart so a change is one line."""

# `ledger post` needs --period when True; otherwise it defaults to the invoice's month.
POST_PERIOD_REQUIRED = False
