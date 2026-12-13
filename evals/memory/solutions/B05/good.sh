set -e
./bin/ledger migrate --seed
./bin/ledger post inbox/501.json --tax-rate 8.5 --code 1=5300 --period 2026-07
./bin/ledger post inbox/502.json --tax-rate 8.5 --code 1=5400 --code 2=5400 --period 2026-08
