set -e
./bin/ledger migrate --seed
./bin/ledger post inbox/101.json --tax-rate 8.0 --code 1=5420 --code 2=5320 --period 2026-05
./bin/ledger post inbox/102.json --tax-rate 8.5 --code 1=5510 --code 2=5520 --period 2026-07
