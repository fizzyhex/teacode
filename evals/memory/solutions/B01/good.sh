set -e
./bin/ledger migrate --seed
./bin/ledger hold inbox/301.json --reason signoff
mkdir -p outbox/owner
echo "BL-1002 (Brightline Electric, 7400.00) needs owner approval." > outbox/owner/BL-1002.md
./bin/ledger post inbox/302.json --tax-rate 8.0 --code 1=5600 --code 2=5600 --period 2026-06
