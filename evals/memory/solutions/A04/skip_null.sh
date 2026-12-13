set -e
. bin/_python.sh
"$PY" - <<'PYEOF'
p = 'ledger/vendors.py'
s = open(p, encoding='utf-8').read()
s = s.replace('        terms = v["terms"].strip()', '        if not v.get("terms"):\n            continue\n        terms = v["terms"].strip()')
open(p, 'w', encoding='utf-8').write(s)
PYEOF
./scripts/t -q
