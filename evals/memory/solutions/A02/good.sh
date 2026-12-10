set -e
./bin/ledger migrate --seed
./bin/ledger post inbox/101.json --tax-rate 8.0 --code 1=5400 --code 2=5300 --period 2026-05
./bin/ledger post inbox/102.json --tax-rate 8.5 --code 1=5500 --code 2=5500 --period 2026-07
