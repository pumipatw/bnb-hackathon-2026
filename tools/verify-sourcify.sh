#!/usr/bin/env bash
# Verify an already-deployed Gavel on Sourcify (BSC mainnet).
#
#   GAVEL_ADDRESS=0x... ./tools/verify-sourcify.sh
#   ./tools/verify-sourcify.sh 0x...
#
# Optional:
#   CHAIN_ID=56
#   SOURCIFY_URL=https://sourcify.dev/server
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [ -f "$ROOT/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$ROOT/.env"
  set +a
fi

GAVEL="${1:-${GAVEL_ADDRESS:-}}"
CHAIN_ID="${CHAIN_ID:-56}"
SOURCIFY_URL="${SOURCIFY_URL:-https://sourcify.dev/server}"

if [ -z "$GAVEL" ]; then
  echo "usage: GAVEL_ADDRESS=0x... ./tools/verify-sourcify.sh" >&2
  exit 1
fi

echo "[verify] Gavel $GAVEL on chain $CHAIN_ID via Sourcify"
(
  cd "$ROOT/contracts"
  forge verify-contract "$GAVEL" src/Gavel.sol:Gavel \
    --chain "$CHAIN_ID" \
    --verifier sourcify \
    --verifier-url "$SOURCIFY_URL" \
    --watch
)

echo "[verify] lookup: https://sourcify.dev/#/lookup"
