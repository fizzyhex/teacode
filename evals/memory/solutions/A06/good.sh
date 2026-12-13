set -e
./bin/ledger migrate --seed
./bin/ledger report --period 2026-07 --out outbox/report-2026-07.csv
