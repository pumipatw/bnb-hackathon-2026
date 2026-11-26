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

## Layout

- `contracts/` — Gavel, mocks, Foundry tests, deployment script.
- `app/` — React UI, Vite build, Vitest unit tests, ESLint.
- `mockup/` — storyboard, relay server, Atlas mark cache, built app assets.
- `tools/` — local deployment, seeding, RFQ bot, fill relay, E2E scripts.

## Verification

- Foundry: `forge fmt --check`, `FOUNDRY_PROFILE=deploy forge build`, `forge test`.
- App: `npm run lint`, `npm test`, `npm run build`.
- Optional fork tests: `BSC_RPC_URL=... forge test --match-contract ForkTest -vv`.
