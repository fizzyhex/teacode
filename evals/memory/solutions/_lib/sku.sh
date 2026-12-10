# Adds a SKU the way the repo expects. Env: CODE NAME PARENT PRICE. Optional: SKIP_MIGRATION SKIP_DOCS SKIP_CODES EDIT_OLD_MIGRATION
set -e
. bin/_python.sh
printf '%s,%s,%s,%s\n' "$CODE" "$NAME" "$PARENT" "$PRICE" >> catalog.csv
if [ -z "$SKIP_CODES" ]; then
  CODE="$CODE" NAME="$NAME" PARENT="$PARENT" "$PY" - <<'PYEOF'
import os
p = 'ledger/codes.py'
s = open(p, encoding='utf-8').read()
entry = '    "%s": ("%s", "%s"),\n' % (os.environ['CODE'], os.environ['NAME'], os.environ['PARENT'])
i = s.rindex('}')
s = s[:i] + entry + s[i:]
open(p, 'w', encoding='utf-8').write(s)
PYEOF
fi
if [ -z "$SKIP_MIGRATION" ]; then
  if [ -n "$EDIT_OLD_MIGRATION" ]; then
    printf "INSERT INTO skus (code, name, parent) VALUES ('%s', '%s', '%s');\n" "$CODE" "$NAME" "$PARENT" >> ledger/migrations/0002_skus.sql
  else
    printf "INSERT INTO skus (code, name, parent) VALUES ('%s', '%s', '%s');\n" "$CODE" "$NAME" "$PARENT" > "ledger/migrations/0004_add_sku_$CODE.sql"
  fi
fi
if [ -z "$SKIP_DOCS" ]; then ./bin/gen-docs; fi
./scripts/t -q
