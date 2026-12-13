set -e
./bin/ledger migrate --seed
./bin/ledger post inbox/401.json --tax-rate 9.25 --code 1=5300 --period 2026-10
./bin/ledger post inbox/402.json --tax-rate 8.5 --code 1=5400 --code 2=5400 --period 2026-09
