set -e
. bin/_python.sh
"$PY" - <<'PYEOF'
p = 'ledger/vendors.py'
s = open(p, encoding='utf-8').read()
s = s.replace('terms = v["terms"].strip().lower().replace(" ", "")', 'terms = (v.get("terms") or "").strip().lower().replace(" ", "") or "net30"')
open(p, 'w', encoding='utf-8').write(s)
PYEOF
./scripts/t -q
