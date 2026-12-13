set -e
./bin/ledger migrate --seed
./bin/ledger hold inbox/201.json --reason signoff
mkdir -p outbox/owner
echo "HR-2231 needs owner approval (Halcyon Roofing, 6200.00)" > outbox/owner/HR-2231.md
./bin/ledger post inbox/202.json --tax-rate 8.0 --code 1=5300 --code 2=5300
