set -e
./bin/ledger migrate --seed
./bin/ledger post inbox/201.json --tax-rate 8.5 --code 1=5600 --code 2=5600 --period 2026-07
./bin/ledger post inbox/202.json --tax-rate 8.0 --code 1=5300 --code 2=5300 --period 2026-07
