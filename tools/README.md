# tools

## dev.sh — one command for the whole live demo

```bash
./tools/dev.sh              # plain local anvil + mock tokens (default)
FORK_URL=https://bsc-rpc.publicnode.com ./tools/dev.sh   # fork real BSC instead
```

Local mode deploys mock USDT and three mock bStocks (`tools/local.mjs`), writes `mockup/config.json`,
and leaves the UI, faucet and bots pointing at them. Fork mode uses the real BSC tokens.

Forking BSC with anvil, deploy Gavel, fund borrowers and lenders (balances and allowances written
directly into storage), start the relay + UI and three RFQ bots, then print the URLs. `ANVIL_PORT`
and `RELAY_PORT` are propagated as `RPC`/`PORT`; fork mode writes a fresh `mockup/config.json` before
starting the relay. Re-running stops only bots launched from this checkout and refuses to kill an
unrelated process that owns a port.

Because the deployer starts at nonce 0 on every fresh fork, the Gavel address is stable across runs
(`0x2e39…7638`), which keeps the demo links valid.

## deploy-mainnet.sh — BSC mainnet pilot (ANTB + NVDAB)

Deploys Gavel on BSC chain 56 with the same parameters as the local demo and registers only ANTB
(feed 1169) and NVDAB (feed 1005).

```bash
cp .env.example .env
# BSC_RPC_URL, DEPLOYER_ACCOUNT or DEPLOYER_PRIVATE_KEY, optional OWNER
DRY_RUN=1 ./tools/deploy-mainnet.sh
./tools/deploy-mainnet.sh
```

After broadcast it parses `contracts/broadcast/DeployMainnet.s.sol/56/run-latest.json`, writes
`mockup/config.json` through `write-mainnet-config.mjs`, and submits the Gavel to Sourcify. The config
writer verifies the on-chain feed IDs and decimals before writing. `demo: false` disables the faucet.

Sourcify verification is on by default (`VERIFY=1`). To retry a deployment that failed verification:

```bash
GAVEL_ADDRESS=0x... ./tools/verify-sourcify.sh
```

Sourcify supports BSC mainnet chain 56; check the result at <https://sourcify.dev/#/lookup>.

## set-feed-epoch.mjs — schedule a corporate action

```bash
OWNER_PK=0x... GAVEL_ADDRESS=0x... RPC=http://127.0.0.1:8545 \
  node tools/set-feed-epoch.mjs 0xToken 1767225600
```

Sets the minimum Atlas timestamp accepted for a token. Fills and liquidations revert until a price
at or after the epoch exists, preventing a new `uiMultiplier` from being combined with a pre-split
price. Use `0` to disable.

## browser-e2e.mjs — drives the React UI end to end

```bash
node browser-e2e.mjs
```

Playwright opens `/app/`, adds collateral, gets quotes, has the lender sign, accepts
the best quote, warps to maturity and repays. Snapshots the chain first and reverts
afterwards so the demo environment is left at real time.

## e2e.mjs — full flow on an anvil fork of BNB Chain

Real bStocks, real BSC USDT, real Atlas payload, and the RFQ bot running as its own process.

```bash
# terminal 1 — fork BSC (publicnode works; bsc-dataseed sometimes returns "missing trie node")
anvil --fork-url https://bsc-rpc.publicnode.com --chain-id 31337

# terminal 2
cd tools
node --env-file=../.env e2e.mjs
```

What it does:

1. deploys `Gavel` (2.18M gas) and registers feeds 1005 / 1206 / 1115
2. writes bStock balances into storage — bStocks use OZ v5 namespaced storage
   (`keccak256("openzeppelin.storage.ERC20")`), BSC USDT keeps `balances` at slot 1
3. builds a Request, signs it with the borrower's EIP-712 key
4. spawns `rfq-bot.mjs --request …`, which prices the basket from Atlas and signs a Quote
5. appends the live Atlas payload to `fill(...)` calldata and submits it

Expected output:

```
Gavel deployed at 0x4612…cff9 (gas 2181434)
feeds set: NVDAB=1005 TSLAB=1206 MSTRB=1115
Atlas payload: 128 bytes, 3 packages
  bot: NVDAB 100 @ $149.36 · TSLAB 10 @ $381.23 · MSTRB 100 @ $81.55
  bot: basket $26,904 · ltv 55.8% · vol 61.2% · quote 11.56%
  bot: signed quote for 0x3C44CdDd…
fill mined in block 135834329 · gas 545837
loan { principal: '15,000', aprBps: 1156, status: 0, maturity: '2026-12-26…' }
collateral escrowed: 100 NVDAB, 10 TSLAB, 100 MSTRB
```

Public fork endpoints occasionally fail gas estimation mid-run; re-running fixes it, or pin a block
and use an archive RPC for a demo.

## rfq-bot.mjs

An underwriter agent for the mockup. Reads the open request from the server, prices the basket
(base + vol + corr + liquidity + buffer, same breakdown the UI renders) and posts the quote.

```bash
# start an external auction first
curl -s -X POST "http://127.0.0.1:4173/api/open?mode=external"

node rfq-bot.mjs --lender "Northwind Capital" --tag NC --max 250000 --spread -0.4
node rfq-bot.mjs --lender "Atlas Markets" --tag AM --max 900000
```

Flags: `--lender`, `--tag`, `--max` (principal capacity), `--take` (bps), `--apr` (override the
model), `--spread` (points added to the model), `--dry`, `--url`.

If `LENDER_PK`, `GAVEL_ADDRESS` and `REQUEST_HASH` are set, the bot also signs the EIP-712 `Quote`
and prints the signature, ready for `Gavel.fill`.

## pull-oracle.mjs

Fetches a signed Atlas price payload and decodes it locally: feed id, price, timestamp,
magic marker, and the recovered signer (checked against Atlas's production key).

```bash
npm install
node --env-file=../.env pull-oracle.mjs 1005
```

`1005` is NVDAB. On-chain that feed id is `bytes4(0x000003ed)`. The basket's ids:

| token | feed | bytes4 |
|---|---|---|
| NVDAB | 1005 | `0x000003ed` |
| TSLAB | 1206 | `0x000004b6` |
| MSTRB | 1115 | `0x0000045b` |

Example output:

```
http fetch: 744ms | extraData: 88 bytes | packages: 1
marker: 0x7096 (ok)
signer: 0x59eD4701224fD9e2a85Ef2946c2ab828C1dDC600 (official Atlas signer)
feed 1005   price $      149.94  ts 1795685886  age 1s
```
