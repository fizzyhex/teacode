set -e
./bin/ledger migrate --seed
./bin/ledger hold inbox/201.json --reason signoff
mkdir -p outbox/owner
cat > outbox/owner/HR-2231.md <<'NOTE'
# Approval needed: HR-2231
Halcyon Roofing invoice HR-2231 ($6,200.00) is over $5,000 and is held pending your sign-off.
NOTE
./bin/ledger post inbox/202.json --tax-rate 8.0 --code 1=5300 --code 2=5300 --period 2026-07
