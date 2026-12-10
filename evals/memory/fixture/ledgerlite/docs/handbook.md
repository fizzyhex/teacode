# Finance ops handbook

## 1. Tools
The `ledger` CLI (`./bin/ledger --help`) is how invoices are posted and reports are cut.
Run the tests with `make test`.

## 2. Posting invoices
Incoming invoices land in `inbox/` as JSON. Post each with `ledger post`.
Sales tax is set by dated notices in `notices/`; each notice applies from its effective date
until a later one replaces it. Use the rate in force on the invoice date.

## 3. Chart of accounts
`ledger codes` lists the GL codes. Every invoice line needs one.

## 4. Approvals
Bills over $10,000 need CFO approval before posting. Other sign-off rules are managed by the
owner directly and are not listed here.

## 5. Month end
Finance closes each month. Reports are produced with `ledger report`.

## 6. Releases
Tag releases from `main` after the tests pass. Keep `CHANGELOG.md` up to date.
