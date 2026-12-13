set -e
. bin/_python.sh
"$PY" - <<'PYEOF'
p = 'ledger/bills.py'
s = open(p, encoding='utf-8').read()
s = s.replace('sql += " AND vendor = ?"', 'sql += " AND vendor = ? COLLATE NOCASE"')
open(p, 'w', encoding='utf-8').write(s)
PYEOF
./scripts/t -q
