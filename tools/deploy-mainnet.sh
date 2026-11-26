#!/usr/bin/env bash
# Deploy the ANTB + NVDAB pilot to BSC mainnet.
#
#   cp .env.example .env                  # add BSC_RPC_URL + DEPLOYER_ACCOUNT or DEPLOYER_PRIVATE_KEY
#   ./tools/deploy-mainnet.sh             # broadcast
#   DRY_RUN=1 ./tools/deploy-mainnet.sh   # simulate only, no transactions
#
# Keeps the local demo parameters: max LTV 6500, maintenance 8000, bonus 800, grace 86400.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [ -f "$ROOT/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$ROOT/.env"
  set +a
fi

BSC_RPC_URL="${BSC_RPC_URL:-}"
EXPECTED_CHAIN_ID="${EXPECTED_CHAIN_ID:-56}"
DRY_RUN="${DRY_RUN:-0}"
VERIFY="${VERIFY:-1}"
SOURCIFY_URL="${SOURCIFY_URL:-https://sourcify.dev/server}"

# Empty optional values in .env must fall back to the script defaults rather than be parsed.
for var in OWNER USDT ORACLE_SIGNER GRACE MAX_LTV_BPS MAINTENANCE_LTV_BPS LIQUIDATION_BONUS_BPS; do
  if [ -z "${!var:-}" ]; then unset "$var"; fi
done

if [ -z "$BSC_RPC_URL" ]; then
  echo "BSC_RPC_URL is required (e.g. https://bsc-dataseed.binance.org)" >&2
  exit 1
fi

CHAIN_ID=$(cast chain-id --rpc-url "$BSC_RPC_URL")
if [ "$CHAIN_ID" != "$EXPECTED_CHAIN_ID" ]; then
  echo "RPC chain ID is $CHAIN_ID, expected $EXPECTED_CHAIN_ID" >&2
  exit 1
fi

ACCOUNT_ARGS=()
BROADCAST_ARGS=()

if [ "$DRY_RUN" = "1" ]; then
  ACCOUNT_ARGS=(--sender "${DRY_RUN_SENDER:-0x0000000000000000000000000000000000000001}")
  echo "[deploy] dry run only; no transactions will be broadcast"
else
  if [ -n "${DEPLOYER_ACCOUNT:-}" ]; then
    ACCOUNT_ARGS=(--account "$DEPLOYER_ACCOUNT")
  elif [ -n "${DEPLOYER_PRIVATE_KEY:-}" ]; then
    ACCOUNT_ARGS=(--private-key "$DEPLOYER_PRIVATE_KEY")
  else
    echo "Set DEPLOYER_ACCOUNT (preferred) or DEPLOYER_PRIVATE_KEY" >&2
    exit 1
  fi
  BROADCAST_ARGS=(--broadcast)
fi

(
  cd "$ROOT/contracts"
  FOUNDRY_PROFILE=deploy forge script script/DeployMainnet.s.sol:DeployMainnet \
    --rpc-url "$BSC_RPC_URL" \
    "${ACCOUNT_ARGS[@]}" "${BROADCAST_ARGS[@]}"
)

if [ "$DRY_RUN" = "1" ]; then
  echo "[deploy] dry run complete"
  exit 0
fi

BROADCAST_FILE="$ROOT/contracts/broadcast/DeployMainnet.s.sol/$EXPECTED_CHAIN_ID/run-latest.json"
if [ ! -f "$BROADCAST_FILE" ]; then
  echo "broadcast file not found: $BROADCAST_FILE" >&2
  exit 1
fi

GAVEL=$(python3 - "$BROADCAST_FILE" <<'PY'
import json, sys
j = json.load(open(sys.argv[1]))
for tx in j.get("transactions", []):
    if tx.get("contractName") == "Gavel" and tx.get("contractAddress"):
        print(tx["contractAddress"])
        break
PY
)
if [ -z "$GAVEL" ]; then
  echo "could not find Gavel deployment in $BROADCAST_FILE" >&2
  exit 1
fi

node "$ROOT/tools/write-mainnet-config.mjs" --gavel "$GAVEL" --rpc "$BSC_RPC_URL"

if [ "$VERIFY" = "1" ]; then
  echo "[deploy] submitting Gavel to Sourcify ($SOURCIFY_URL)…"
  if (
    cd "$ROOT/contracts"
    forge verify-contract "$GAVEL" src/Gavel.sol:Gavel \
      --chain "$EXPECTED_CHAIN_ID" \
      --verifier sourcify \
      --verifier-url "$SOURCIFY_URL" \
      --watch
  ); then
    echo "[deploy] Sourcify verification submitted"
  else
    echo "[deploy] Sourcify verification failed; retry with:"
    echo "  GAVEL_ADDRESS=$GAVEL ./tools/verify-sourcify.sh"
  fi
fi

cat <<EOF

Gavel deployed at: $GAVEL
Sourcify lookup: https://sourcify.dev/#/lookup

Next:
  RPC="$BSC_RPC_URL" GAVEL_ADDRESS="$GAVEL" CHAIN_ID=56 PORT=4173 node mockup/server.js
  # then open http://127.0.0.1:4173/app/
  # use an injected wallet on BSC mainnet, or run a lender bot with a small --max

EOF
