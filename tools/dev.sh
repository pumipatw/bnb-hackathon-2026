#!/usr/bin/env bash
# Bring up the whole live demo on a forked BSC anvil:
#   anvil fork -> deploy Gavel -> fund borrowers/lenders -> relay server -> RFQ bots
#
#   ./tools/dev.sh                 # plain local chain with mock tokens
#   FORK_URL=... ./tools/dev.sh    # fork a real BSC node
#   FORK_BLOCK=135800000 ./tools/dev.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FORK_URL="${FORK_URL:-}"   # empty = plain local chain with mock tokens
ANVIL_PORT="${ANVIL_PORT:-8545}"
RELAY_PORT="${RELAY_PORT:-4173}"
export RPC="http://127.0.0.1:${ANVIL_PORT}"
export CHAIN_ID=31337
export RELAY="http://127.0.0.1:${RELAY_PORT}"
FORK_ARGS=""
[ -n "${FORK_BLOCK:-}" ] && FORK_ARGS="--fork-block-number $FORK_BLOCK"

log() { printf '\033[90m[dev]\033[0m %s\n' "$*"; }

free_port() {
  local port=$1 pid cmd
  pid=$(ss -ltnp "sport = :$port" 2>/dev/null | grep -oP 'pid=\K[0-9]+' | head -1 || true)
  if [ -n "${pid:-}" ]; then
    cmd=$(ps -p "$pid" -o args= 2>/dev/null || true)
    case "$cmd" in
      *anvil*|*"$ROOT"*|*"mockup/server.js"*|*"node server.js"*)
        log "stopping previous demo process on port $port: $cmd"
        kill "$pid" 2>/dev/null || true
        sleep 0.5
        ;;
      *)
        log "port $port is held by an unrelated process; refusing to kill it: $cmd"
        exit 1
        ;;
    esac
  fi
}

# Stop only bots launched from this checkout.
pkill -f "$ROOT/tools/rfq-bot.mjs" 2>/dev/null || true
pkill -f "$ROOT/tools/fill-relay.mjs" 2>/dev/null || true
sleep 0.3

log "clearing ports $ANVIL_PORT and $RELAY_PORT"
free_port "$ANVIL_PORT"
free_port "$RELAY_PORT"

if [ -n "$FORK_URL" ]; then
  log "starting anvil fork of $FORK_URL"
  nohup bash -c "exec anvil --fork-url '$FORK_URL' --chain-id 31337 --port $ANVIL_PORT --allow-origin '*' $FORK_ARGS" \
    >/tmp/opencode/anvil.log 2>&1 </dev/null &
else
  log "starting plain anvil (mock tokens, no fork)"
  nohup bash -c "exec anvil --chain-id 31337 --port $ANVIL_PORT --allow-origin '*'" \
    >/tmp/opencode/anvil.log 2>&1 </dev/null &
fi
disown

for _ in $(seq 1 60); do
  cast block-number --rpc-url "$RPC" >/dev/null 2>&1 && break
  sleep 1
done
log "anvil up at block $(cast block-number --rpc-url "$RPC")"

GAVEL=""
if [ -z "$FORK_URL" ]; then
  log "deploying mock tokens + Gavel"
  LOCAL=$(cd "$ROOT/tools" && node local.mjs | tail -3)
  GAVEL=$(printf '%s\n' "$LOCAL" | sed -n 's/^GAVEL=//p' | head -1)
  [ -n "$GAVEL" ] || { echo "local deploy failed:"; echo "$LOCAL"; exit 1; }
  log "Gavel $GAVEL (mock USDT + mock bStocks)"
else
  log "deploying Gavel + funding real-BSC fork accounts"
  SEED=$(cd "$ROOT/tools" && node --env-file="$ROOT/.env" seed.mjs --fork | tail -8)
  GAVEL=$(printf '%s\n' "$SEED" | sed -n 's/^GAVEL=//p' | head -1)
  [ -n "$GAVEL" ] || { echo "fork seed failed:"; echo "$SEED"; exit 1; }
  log "Gavel $GAVEL (fork config written)"
fi

log "starting relay + UI"
nohup bash -c "cd '$ROOT/mockup' && exec env PORT='$RELAY_PORT' GAVEL_ADDRESS='$GAVEL' RPC='$RPC' CHAIN_ID=31337 node server.js" \
  >/tmp/opencode/gavel-node.log 2>&1 </dev/null &
disown
for _ in $(seq 1 40); do
  curl -sf "http://127.0.0.1:$RELAY_PORT/api/health" >/dev/null 2>&1 && break
  sleep 0.5
done

log "publishing an opening request"
PUBLISH_ARGS=(--publish-only --publish)
[ -n "$FORK_URL" ] && PUBLISH_ARGS+=(--fork)
GAVEL="$GAVEL" RELAY="$RELAY" node --env-file="$ROOT/.env" "$ROOT/tools/seed.mjs" "${PUBLISH_ARGS[@]}" >/tmp/opencode/seed-publish.log 2>&1 || {
  log "seed publish failed; see /tmp/opencode/seed-publish.log"
}
log "Gavel $GAVEL"

log "starting RFQ bots"
start_bot() {
  local name=$1 key=$2 max=$3 spread=$4
  nohup bash -c "exec node '$ROOT/tools/rfq-bot.mjs' --relay --url '$RELAY' --lender '$name' --key $key --gavel $GAVEL --chain-id 31337 --max $max --spread $spread" \
    >"/tmp/opencode/rly-${name// /_}.log" 2>&1 </dev/null &
  disown
}
start_bot "Northwind Capital" "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" 250000 -0.4
start_bot "Atlas Markets" "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" 500000 0
start_bot "Kestrel" "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" 900000 1.2

sleep 3
log "app         http://127.0.0.1:$RELAY_PORT/app/  (#borrow / #underwrite / #wallet)"
log "storyboard  http://127.0.0.1:$RELAY_PORT/"
log "logs: /tmp/opencode/{anvil,gavel-node,rly-*}.log"
