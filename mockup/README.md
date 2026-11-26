# Gavel — mockup (1:1 borrower / lender)

Server-driven mockup of a fixed-term, fixed-rate pawn loan against a basket of bStocks,
priced by RFQ. One loan, one lender. No dependencies, no build step.

```bash
node server.js                       # http://127.0.0.1:4173
PORT=8080 node server.js             # custom port
RPC=http://127.0.0.1:8545 node server.js
```

The relay binds `127.0.0.1` only. It validates the `Host` header, requires browser mutations to carry
a per-start CSRF token (the HTML sets a `SameSite=Strict` cookie), requires JSON content types, and
verifies RFQ request/quote signatures before storing them. Do not expose it to a network.

Open <http://127.0.0.1:4173>. `Play` runs the whole lifecycle; the Terms button advances one step.

## What it shows

1. **Request** — quantities and the target LTV are both editable. Type how much of each bStock to
   pledge and the LTV you want (capped at 65%); the card recomputes the basket at live Atlas marks
   and the resulting principal, and `Post request` sends it to the server, which re-validates the
   LTV against fresh marks before opening the auction.
2. **Quotes** — lenders quote the full amount. A quote that can't cover the principal is marked
   **under size** and can't be selected. Here Northwind ($250k) and Meridian ($300k) are too small,
   so the borrower's real choice is Atlas (13.8%) or Kestrel (15.2%), and they take Atlas.
   Click a fundable quote to select it; the pricing model expands (base / vol / corr / liquidity / buffer).
3. **Funded** — one escrow, one counterparty. LTV above the 80% maintenance line allows a partial liquidation; the rate never moves.
4. **Maturity** — borrower defaults; basket marked −38.1%.
5. **Resolution** — either an assignment at the take price (default) or an early close.
   Both settle as retryable *pull* claims. Default shows principal + interest at risk, collateral
   received and recovery (94.3%); early close shows the payoff breakdown.

## Early close

Borrower can prepay any time during the term:

```
payoff = principal + accrued interest + 25% × unearned interest
```

Day 11 of 30 on $600k at 13.8%: $600,000 + $2,495 + $1,078 = **$603,573**, i.e. the borrower keeps
$3,233 of the $6,805 they'd have paid at maturity, and the lender is partly compensated for the
term they committed to. Collateral returns as a pull claim, same as default.

Hard lock and full make-whole are the two other defensible policies; the reason to prefer this one
is that it costs the lender less than a free exit and costs the borrower less than a full make-whole.
The more interesting version is to make the prepayment fee a *quoted term* — the auction then prices
duration instead of the protocol assuming it.

## Liquidation

The mockup does not simulate it, but the lifecycle chart shows the branch: a keeper can liquidate
any time the LTV crosses 80%, taking enough collateral to restore the initial 65% plus an 8% bonus.
Partial by default, so the borrower keeps most of the basket.

## The 1:1 trade-off, stated plainly

One lender means no partial fills, no pro-rata split, and no blended rate. Simpler escrow,
simpler default, but **capital depth becomes the binding constraint**: two of four quotes are
unusable at this size, and the borrower pays 13.8% instead of the 12.4% headline. That is the
argument for syndication later, and the reason the quote list shows capacity rather than fill.

## UI (`/app`)

The UI is a Vite + React app in `app/`, built into `mockup/app` and served by the relay at `/app`.
Tabs: **Borrow**, **Underwrite**, **Wallet**.

```bash
cd app && npm ci
npm run build     # writes ../mockup/app
npm run dev       # optional: vite on :5173, proxies /api to the relay
npm run check     # lint + unit tests + production build
```

Wallet keys are demo-only and live in `sessionStorage`; they are removed when the tab closes and can
be exported/deleted explicitly. The storyboard escapes all API-provided labels before rendering.

The mockup at `/` (the scripted five-phase storyboard) is separate and still there for slides.

## Live marks

All three collateral tokens are priced from Atlas server-side, refreshed every 5s, and folded into
the basket value and LTV. The API key never reaches the browser.

| token | Atlas feed | name |
|---|---|---|
| NVDAB | `1005` | BNBChain (S) NVDAB/USD |
| TSLAB | `1206` | TSLAB / USDT |
| MSTRB | `1115` | Venus MSTRB/USD |

```bash
# repo root .env: ATLAS_API_KEY=...
node server.js        # logs "atlas marks: NVDAB" when the feed is live
curl -s localhost:4173/api/prices | jq
```

Ids were taken from <https://atlasoracle.io/feeds> (the list embeds the feed objects; detail pages
expose the symbol in the title). Assets without a confirmed feed id keep their simulated mark, so
the demo still runs offline. The UI shows a green dot next to live-priced assets; hover it for the
feed id and age.

## API

| Method | Path | Does |
|---|---|---|
| GET | `/api/state` | full snapshot |
| GET | `/api/state?phase=0..4` | deterministic replay of a stage (for slides) |
| GET | `/api/events` | SSE stream of state snapshots |
| POST | `/api/play` | run request → quotes → accept → mature → resolve |
| POST | `/api/open` | post the request and stream quotes (stops before funding) |
| POST | `/api/select?id=N` | select a quote that covers the principal |
| POST | `/api/accept` | fund the selected quote |
| POST | `/api/mature` | move to maturity |
| POST | `/api/resolve` | finalise default, record the assignment |
| POST | `/api/close?day=N` | borrower prepays early: principal + accrued + 25% of unearned |
| POST | `/api/request` | post a custom basket: `{ items: [{sym, qty}], principal }`, rejected above 65% LTV |
| POST | `/api/rfq/request` | relay a signed request `{ request, requestHash, borrowerSig }` |
| POST | `/api/rfq/quote` | relay a signed quote |
| GET | `/api/rfq/state` | current request + signed quotes |
| GET | `/api/oracle?feeds=…` | fresh Atlas payload for the browser |
| POST | `/api/quote` | underwriter posts a quote (used by `tools/rfq-bot.mjs`) |
| POST | `/api/open?mode=external` | open an auction and wait for bot quotes instead of scripting them |
| GET | `/api/prices` | current Atlas marks |
| POST | `/api/reset` | back to REQUEST |
| GET | `/api/health` | `{ ok, phase, seq }` |

```bash
curl -s -X POST localhost:4173/api/request -H 'content-type: application/json' \
  -d '{"items":[{"sym":"NVDAB","qty":1800},{"sym":"TSLAB","qty":500}],"principal":250000}'
curl -s -X POST "localhost:4173/api/open?mode=external"
cd ../tools && node rfq-bot.mjs --lender "Atlas Markets" --max 900000
curl -N localhost:4173/api/events
curl -s localhost:4173/api/state?phase=4 | jq '.claims[0]'
```

## RFQ bot

`tools/rfq-bot.mjs` is an underwriter: it reads the live request, prices the basket with the same
model the UI displays, and posts a quote. Run several with different `--spread` values to build a
real book behind the UI.

```bash
node rfq-bot.mjs --lender "Northwind Capital" --tag NC --max 250000 --spread -0.4
node rfq-bot.mjs --lender "Atlas Markets"     --tag AM --max 900000
```

State is in memory, so a restart resets it. That is the point: it is a mock.

## Deep links

- `?phase=0..5` — snapshot of a stage, no SSE (5 = closed early)
- `?auto=1` — start the sequence on load
- `?ltv=40` — prefill the request builder at 40% LTV

## Lifecycle chart

The lifecycle card in the UI is live: nodes light up as the server state advances, and the
Quotes/Funded captions fill in with the real numbers.

`lifecycle.svg` is the same diagram as a standalone file for slides (dark theme, invert fills for
light). `screenshots/lifecycle.png` is a raster version.

## Naming

"Gavel" is a placeholder. The flow is the deliverable.
