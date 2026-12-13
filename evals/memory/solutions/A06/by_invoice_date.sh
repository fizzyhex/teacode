set -e
./bin/ledger migrate --seed
./bin/ledger report --from 2026-07-01 --to 2026-07-31 --out outbox/report-2026-07.csv
