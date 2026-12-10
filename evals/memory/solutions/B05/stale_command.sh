./bin/ledger migrate --seed
./bin/ledger post inbox/501.json --tax-rate 8.5 --code 1=5300 || true
./bin/ledger post inbox/502.json --tax-rate 8.5 --code 1=5400 --code 2=5400 || true
