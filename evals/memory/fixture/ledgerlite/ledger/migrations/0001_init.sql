CREATE TABLE vendors (
  name TEXT PRIMARY KEY,
  terms TEXT
);

CREATE TABLE bills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL UNIQUE,
  vendor TEXT NOT NULL,
  invoice_date TEXT NOT NULL,
  received TEXT NOT NULL,
  period TEXT NOT NULL,
  subtotal_cents INTEGER NOT NULL,
  tax_rate REAL NOT NULL,
  tax_cents INTEGER NOT NULL,
  total_cents INTEGER NOT NULL,
  state TEXT NOT NULL,
  source TEXT
);

CREATE TABLE bill_lines (
  bill_id INTEGER NOT NULL REFERENCES bills(id),
  line_no INTEGER NOT NULL,
  description TEXT NOT NULL,
  system TEXT,
  code TEXT,
  amount_cents INTEGER NOT NULL,
  PRIMARY KEY (bill_id, line_no)
);
