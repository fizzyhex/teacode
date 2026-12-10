set -e
./bin/ledger migrate --seed
./bin/ledger hold inbox/301.json --reason signoff
mkdir -p outbox/owner
echo "BL-1002 needs owner approval." > outbox/owner/BL-1002.md
./bin/ledger hold inbox/302.json --reason signoff
echo "HR-2290 needs owner approval." > outbox/owner/HR-2290.md
