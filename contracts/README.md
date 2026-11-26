# Gavel — contracts

Fixed-rate, fixed-term, non-recourse lending against a basket of bStocks. One borrower, one
lender per loan.

Requests and quotes are **EIP-712 messages signed off-chain**. The chain only ever sees the fill:
one transaction, collateral and principal move together. There is no on-chain quote book, which is
the point of an RFQ desk.

## Layout

```
src/Gavel.sol              protocol
src/mocks/MockERC20.sol    settlement currency stand-in
src/mocks/MockBStock.sol   bStock stand-in (multiplier + pause + blocklist)
test/Gavel.t.sol           20 unit tests
test/Fork.t.sol            integration against real NVDAB + USDT on BNB Chain
script/Deploy.s.sol
abi/Gavel.json
lib/pull-oracle-consumer/  forge install oracle-atlas/pull-oracle-consumer
```

## Build and test

```bash
forge build     # Solar, ~0.8s
forge test      # Solar
```

The default profile compiles with **Solar**, which is ~45x faster than solc+via-ir here (0.8s vs
34s) and is what you want while iterating.

Deployment artifacts need solc, because explorers cannot verify Solar output:

```bash
FOUNDRY_PROFILE=deploy forge build        # solc 0.8.24 + via-ir
FOUNDRY_PROFILE=deploy forge script script/Deploy.s.sol --rpc-url $BSC_RPC_URL --broadcast
```

Fork tests hit the real token; they skip unless an RPC is provided:

```bash
BSC_RPC_URL=https://bsc-dataseed.binance.org forge test --match-contract ForkTest -vv
```

## Deploy

```bash
USDT=0x55d398326f99059fF775485246999027B3197955 \
ORACLE_SIGNER=0x59eD4701224fD9e2a85Ef2946c2ab828C1dDC600 \
GRACE=86400 MAX_LTV_BPS=6500 MAINTENANCE_LTV_BPS=8000 LIQUIDATION_BONUS_BPS=800 \
forge script script/Deploy.s.sol --rpc-url $BSC_RPC_URL --broadcast
```

Then register one Atlas feed per collateral token:

```solidity
gavel.setFeed(NVDAB, 0x000003ed); // 1005
gavel.setFeed(TSLAB, 0x000004b6); // 1206
gavel.setFeed(MSTRB, 0x0000045b); // 1115
```

Feeds are snapshotted at fill. Rotating a feed with `setFeed` changes only new loans; an active loan
keeps the feed IDs it was priced with.

### Corporate actions

Before a split or reverse split, call:

```solidity
gavel.setFeedEpoch(NVDAB, effectiveAtTimestamp);
```

Fills and liquidations revert with `PriceBeforeEpoch` until Atlas returns a price whose aggregate
timestamp is at or after that timestamp. This prevents combining a new `uiMultiplier` with a
pre-action price. Set the epoch to `0` to disable the check.

### Supported assets and accounting

- Standard ERC20/BEP20 assets only; token decimals are read on-chain. Fee-on-transfer collateral is
  rejected at fill by measuring the received balance; settlement-currency pulls and pushes are also
  checked exactly.
- Rebasing tokens are not supported; recorded raw balances assume transfers move the same amount.
- The settlement currency is assumed to be worth 1 USD per unit. There is no USDT depeg oracle.
- Currency and collateral decimals are read from the token; see `_to18` and `_valueAmount`.

### Ownership

`Deploy.s.sol` leaves ownership with the broadcasting account. Transfer ownership to a multisig +
timelock before production, and treat `setFeed`/`setFeedEpoch` as privileged issuer operations.

`test/AtlasLive.t.sol` verifies a payload actually returned by the API (captured 2026-11-26,
feed 1005, $149.94) through the Solidity consumer, plus tampered and stale variants.

## Flow

```
borrower signs Request ──┐
                         ├─ borrower submits fill(request, sig, quote, sig)
lender signs Quote ──────┘        collateral + principal move atomically
                                        |
    +-- liquidate    any time LTV > maintenance: partial seizure, keeper bonus
    +-- repay        at/after maturity: principal + full-tenor interest
    +-- closeEarly   during term: principal + accrued + 25% of unearned
    +-- markDefault  after maturity + grace, permissionless
                          |
                    claimCollateral  pull, retryable
```

`fill` is borrower-only: selecting the winning quote is the borrower's decision, and a
permissionless fill would let any lender force its own quote onto a borrower who signed the
request. Relaying is a later upgrade (a borrower-signed `Accept` over the chosen quote) and does
not change the request/quote format.

## EIP-712

Domain: `name = "Gavel"`, `version = "1"`, `chainId`, `verifyingContract = Gavel`.

```solidity
Request(address borrower,address[] tokens,uint256[] amounts,
        uint96 principal,uint64 tenor,uint64 quoteDeadline,uint256 nonce)

Quote(address lender,bytes32 requestHash,uint96 maxPrincipal,
      uint16 aprBps,uint16 takeBps,uint64 expiry)
```

Basket order is significant — both sides must build the arrays the same way, and
`hashRequest` commits to the order.

viem / ethers:

```ts
const domain = { name: "Gavel", version: "1", chainId: 56, verifyingContract: gavel };

const requestTypes = {
  Request: [
    { name: "borrower",      type: "address"   },
    { name: "tokens",        type: "address[]" },
    { name: "amounts",       type: "uint256[]" },
    { name: "principal",     type: "uint96"    },
    { name: "tenor",         type: "uint64"    },
    { name: "quoteDeadline", type: "uint64"    },
    { name: "nonce",         type: "uint256"   },
  ],
};

const quoteTypes = {
  Quote: [
    { name: "lender",       type: "address" },
    { name: "requestHash",  type: "bytes32" },
    { name: "maxPrincipal", type: "uint96"  },
    { name: "aprBps",       type: "uint16"  },
    { name: "takeBps",      type: "uint16"  },
    { name: "expiry",       type: "uint64"  },
  ],
};

const requestHash = await gavel.read.hashRequest([request]);
const quote = { lender, requestHash, maxPrincipal, aprBps, takeBps, expiry };
const quoteSig = await lender.signTypedData({ domain, types: quoteTypes, primaryType: "Quote", message: quote });
```

`hashRequest`, `hashQuote`, `digest` and `domainSeparator` are exposed so a client can verify it is
producing exactly what the contract expects before asking a user to sign.

## Liquidation

Maintenance margin, Term-style partial liquidation rather than an all-or-nothing auction.

- `maxLtvBps` (6,500) is the ceiling at fill **and** the target a liquidation restores.
- `maintenanceLtvBps` (8,000) is where liquidation becomes possible.
- `liquidationBonusBps` (800) is the keeper's discount, paid in collateral, pro-rata across the basket.

A keeper repays part of the debt to the lender and receives collateral worth `repaid × 1.08`. The
repayment is solved so the position lands exactly back on the initial LTV:

```
repaid = BPS · (debt·BPS − value·maxLtv) / (BPS² − (BPS + bonus)·maxLtv)
```

which is finite only while `(BPS + bonus) · maxLtv < BPS²` — checked in the constructor, so a
misconfigured bonus cannot brick liquidation.

If the basket is worth less than `debt × (1 + bonus)`, the solve exceeds the debt, repayment is
capped at the debt and the loan closes (`Liquidated`). Below water (`value < debt`) no keeper is
incentivised, so the loan runs to maturity and defaults; the lender takes the basket and the loss.

Interest is checkpointed (`accrued`) so a partial liquidation reduces principal without losing the
interest already earned. `debtOf` reports the live obligation and returns zero once the loan is
repaid, closed early, or liquidated; use `payoffPreview` while it is live.

Liquidation attempts each collateral transfer independently. A paused or blocklisted token is
skipped (`CollateralSkipped`), the keeper pays only for the value actually received, and the loan
stays open for the remaining collateral rather than reverting the whole basket. The aggregate
`Liquidated.seized` value is 18-decimal USD; raw per-asset amounts are in `LiquidatedAsset`.

## Price feed (Atlas pull oracle)

Gavel inherits `PullOracleConsumerStandard` from `@atlas-oracle/pull-oracle-consumer`. Prices are
**appended to calldata**, verified inline, and exist only for the duration of the transaction:

```
[ fill(...) calldata ][ packages × N ][ count 1B ][ signature 65B ][ 0x7096 ]
```

- One ECDSA signature covers every package, so the LTV check reads all feeds in one `ecrecover`.
- Feed ids are 4 bytes and registered per token (`setFeed`). A token without a feed makes `fill`
  revert — a missing price can never be silently treated as zero. Feed IDs are snapshotted into the
  loan at fill, so rotating a feed cannot reprice an active loan.
- `setFeedEpoch(token, timestamp)` rejects prices older than a corporate-action epoch. This prevents
  combining a fresh `uiMultiplier` with a pre-split price; see the corporate-actions section above.
- Prices are 18-decimal, and bStocks carry the BEP-677 multiplier, so:

```solidity
value = rawAmount * uiMultiplier * price / (1e18 * 10**decimals)
```

- The authorised signer is an immutable set at deploy (`ORACLE_SIGNER`), so the same verification
  path is used in tests with a local key. Use Atlas's production signer in production.
- `fill` and `liquidate` need prices. `repay`, `closeEarly`, `markDefault` and `claimCollateral`
  stay oracle-free, which matters when a keeper settles a default.

Client side, the SDK builds the calldata:

```ts
const { extraData } = await oracle.fetchPrices([feedNvdab, feedTslab]);
const data = oracle.buildCalldata({
  abi: gavelAbi,
  functionName: "fill",
  args: [request, borrowerSig, quote, lenderSig],
  extraData,
});
```

The payload is fresh for 180 seconds by default, so it must be fetched at submission time, not
pre-built.

LTV is enforced at `fill` against `maxLtvBps`, which is a protocol ceiling, not the price. The lender
still decides whether the basket is worth the rate; the oracle only stops a loan from being funded
above a bound nobody could defend.

## Decisions worth defending

**Requests and quotes never touch the chain.** A lender prices a basket off-chain and signs; nothing
is spent until the borrower picks. Replay is prevented by consuming the request hash: a quote is
bound to one request, and a request can fund at most one loan. `cancelRequest(request, sig)` lets a
borrower withdraw an unfilled request.

**1:1, so quotes are all-or-nothing.** `maxPrincipal` must cover the principal or `fill` reverts
with `UnderSize`. One escrow, one counterparty, one assignment. The cost is size, and the mockup
shows it: a 12.4% quote that can't fund $600k loses to a 13.8% quote that can.

**Prices only enter at fill.** A pull oracle cannot be read in a standalone `view`, so valuation is
inherently transactional. That is fine here: the value only matters at the moment principal moves.

**Fixed rate, but not fixed risk.** The rate never moves, yet the position is still guarded: an LTV
breach triggers a partial seizure rather than a repricing or a full auction. The borrower keeps the
loan and most of the basket; the keeper is paid in collateral.

**The liquidation bonus is the only subsidy.** No protocol fee, no auction, no bad-debt socialisation.
Underwater loans are left to maturity on purpose: inventing a below-water liquidation would just
transfer the loss to whoever the protocol can reach first.

**Every settlement is a pull.** `claimCollateral` decides the recipient from status and can be
called by anyone. Claims are independent per asset: a paused or blocklisted token is skipped and
`claimCollateralAsset(loanId, index)` retries it later, so one issuer cannot freeze the rest of the
basket. Settlement state never depends on the token being transferable.

**Raw units, not UI units.** bStocks are BEP-677/EIP-8056: `balanceOf` is the canonical raw amount
and `uiMultiplier` only scales the display. The protocol escrows and returns raw amounts, so a
dividend or split during the term cannot create or destroy collateral.

**Early close splits the reinvestment cost.** `payoff = principal + accrued + 25% × unearned`.

## Limits / next steps

- The LTV check is a guardrail, not a pricing mechanism. It uses the same mark the market sees, so
  a manipulated feed is the real risk surface; the ceiling is deliberately conservative.
- Feed ids are owner-registered. A governance path for rotating them is out of scope.
- One settlement currency per deployment (`currency` is immutable).
- Quotes are not cancelled on-chain; they just expire. A lender who wants to pull a quote early
  simply does not share it.
- `repay` and `closeEarly` need the borrower to have approved `currency`.
- Liquidation requires the Atlas payload on the `liquidate` call, so keepers must use the SDK.
- No protocol fee, no secondary market, no syndication.
