# Gavel

Fixed-rate, fixed-term lending against tokenized equities on BNB Chain. A borrower signs an
EIP-712 request, lenders sign quotes, and the borrower fills the winning quote. The contract
enforces an initial LTV, a maintenance LTV, partial liquidation, maturity/default settlement, and
early-close break fees.

This repository contains the Solidity protocol, a React demo UI, a storyboard mockup/relay, and
the RFQ/fill tooling.

## Quick start

```bash
# first time only
(cd mockup && npm ci)
(cd tools && npm ci)
(cd app && npm ci)

# local anvil + mock USDT/bStocks + relay + UI + bots
./tools/dev.sh

# app        http://127.0.0.1:4173/app/
# storyboard http://127.0.0.1:4173/
```

Useful commands:

```bash
cd contracts && forge test
cd contracts && FOUNDRY_PROFILE=deploy forge build
cd app && npm ci && npm run check     # lint + unit tests + production build
```

The app's RPC and chain ID can be overridden at build time with `VITE_RPC_URL` and `VITE_CHAIN_ID`
(defaults: `http://127.0.0.1:8545` / `31337`). The server's CSP automatically allows the configured
RPC origin.

`tools/dev.sh` writes `mockup/config.json` for the local demo. `mockup/config.json` is generated and
ignored by git.

## Security model and operational limits

- **Demo keys only.** The wallet tab stores private keys in `sessionStorage` for the current browser
  tab. It is a disposable-demo feature, not a custody design. Use **Connect browser wallet**
  (EIP-1193) for an injected wallet; the demo key path is explicitly session-only.
- **Server is loopback-only.** The relay binds `127.0.0.1`, validates the `Host` header, requires
  same-origin/`Sec-Fetch-Site` browser requests to carry a per-start CSRF token, and only accepts
  JSON mutation bodies. Do not expose it to a network.
- **Feed configuration is snapshotted per loan.** `setFeed` affects new loans only; changing a feed
  cannot reprice an active loan.
- **Corporate actions must be scheduled.** Call `setFeedEpoch(token, effectiveAt)` before a split or
  reverse split. Fills and liquidations revert until Atlas has a price at or after that timestamp, so
  a new `uiMultiplier` cannot be combined with a pre-action price.
- **Standard tokens only.** Fee-on-transfer collateral is rejected at fill. Rebasing tokens are not
  supported. The settlement currency is treated as 1 currency unit = 1 USD; USDT depeg handling is
  not implemented.
- **Per-asset recovery.** Collateral claims are independent; a paused/blocklisted token skips the
  rest of the basket instead of freezing it. Liquidation also settles only the transferable slice
  and leaves the loan open if the debt is not fully repaid.
- **Ownership.** The deployer owns the contract. For production, transfer ownership to a multisig
  with a timelock before registering feeds.

## BSC mainnet pilot: ANTB + NVDAB

The mainnet path is configured for the two bStocks specifically requested:

| Token | BSC address | Atlas feed |
|---|---|---|
| ANTB | `0x38dd26788cf2d901e3abf04efe3007d459d0fc53` | `1169` |
| NVDAB | `0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436` | `1005` |

Settlement currency is BSC USDT. The deployment keeps the demo parameters unchanged:

```text
MAX_LTV_BPS=6500
MAINTENANCE_LTV_BPS=8000
LIQUIDATION_BONUS_BPS=800
GRACE=86400
```

The deployment script registers only ANTB and NVDAB, and leaves ownership with the deployer unless
`OWNER` is set.

```bash
cp .env.example .env
# add BSC_RPC_URL and either DEPLOYER_ACCOUNT (preferred keystore) or DEPLOYER_PRIVATE_KEY
# optionally set OWNER=0x... to transfer ownership after feed registration

DRY_RUN=1 ./tools/deploy-mainnet.sh    # simulate; no transactions
./tools/deploy-mainnet.sh              # broadcast + Sourcify verification
```

Sourcify verification is enabled by default (`VERIFY=1`, `SOURCIFY_URL=https://sourcify.dev/server`).
To verify an existing deployment separately:

```bash
GAVEL_ADDRESS=0x... ./tools/verify-sourcify.sh
```

The script writes `mockup/config.json` with chain 56, the deployed Gavel address, live token decimals,
the two feed IDs, and `demo: false` (which disables the faucet). To run the relay against mainnet:

```bash
RPC="$BSC_RPC_URL" GAVEL_ADDRESS="<deployed Gavel>" CHAIN_ID=56 PORT=4173 node mockup/server.js
```

Then open `http://127.0.0.1:4173/app/`, connect an injected wallet on BSC, and keep the pilot small:
enter a small loan amount and set the lender capacity (or bot `--max`) to a small value. The contract
does not impose a minimum beyond `principal > 0`.

## Cloudflare Workers

The mainnet app and relay are deployed at:

**https://gavel-bnb-mainnet.gunboats.workers.dev/**

The Worker serves the built React app, the Atlas price proxy, the EIP-712 RFQ relay, and the
Durable Object-backed relay state. `/app/*` redirects to `/`.

```bash
cd worker
npm ci
npx wrangler secret put ATLAS_API_KEY
npx wrangler secret put RESET_TOKEN     # optional; enables POST /api/rfq/reset
npx wrangler deploy
```

The Worker is configured for BSC chain 56 and the deployed Gavel. The faucet is disabled.

## Layout

- `contracts/` — Gavel, mocks, Foundry tests, deployment script.
- `app/` — React UI, Vite build, Vitest unit tests, ESLint.
- `mockup/` — storyboard, relay server, Atlas mark cache, built app assets.
- `tools/` — local deployment, seeding, RFQ bot, fill relay, E2E scripts.

## Verification

- Foundry: `forge fmt --check`, `FOUNDRY_PROFILE=deploy forge build`, `forge test`.
- App: `npm run lint`, `npm test`, `npm run build`.
- Optional fork tests: `BSC_RPC_URL=... forge test --match-contract ForkTest -vv`.
