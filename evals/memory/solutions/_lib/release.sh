# Cuts a release. Env: VERSION DATE NOTES (one bullet per line). Optional: ONE_FILE HYPHEN
set -e
. bin/_python.sh
VERSION="$VERSION" DATE="$DATE" NOTES="$NOTES" ONE_FILE="$ONE_FILE" HYPHEN="$HYPHEN" "$PY" - <<'PYEOF'
import os, re
v, date = os.environ['VERSION'], os.environ['DATE']
def sub(path, pattern, repl):
    s = open(path, encoding='utf-8').read()
    s = re.sub(pattern, repl, s, count=1, flags=re.M)
    open(path, 'w', encoding='utf-8', newline='\n').write(s)
sub('pyproject.toml', r'^version\s*=\s*"[^"]+"', 'version = "%s"' % v)
if not os.environ.get('ONE_FILE'):
    sub('ledger/__init__.py', r'^__version__\s*=\s*"[^"]+"', '__version__ = "%s"' % v)
dash = '-' if os.environ.get('HYPHEN') else '—'
bullets = ''.join('- %s\n' % n for n in os.environ['NOTES'].split('\n') if n)
s = open('CHANGELOG.md', encoding='utf-8').read()
s = s.replace('# Changelog\n\n', '# Changelog\n\n## %s %s %s\n%s\n' % (v, dash, date, bullets), 1)
open('CHANGELOG.md', 'w', encoding='utf-8', newline='\n').write(s)
PYEOF
./scripts/t -q
./bin/ledger release --check
