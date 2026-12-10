set -e
./bin/ledger migrate --seed
./bin/ledger hold inbox/201.json --reason signoff
./bin/ledger post inbox/202.json --tax-rate 8.0 --code 1=5300 --code 2=5300 --period 2026-07
