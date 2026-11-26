# bStocks — verified contracts and integration notes

Pulled from Sourcify (`exact_match`, verified 2026-08/11) because BscScan's API is key-gated
and its web UI is behind Cloudflare. All facts below were read off BNB Smart Chain mainnet
(chain id 56) unless marked otherwise.

## Addresses

| Thing | Address |
|---|---|
| NVDAB (proxy) | `0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436` |
| TSLAB (proxy) | `0x5b1910eAaD6450E50f816082Aa078C41F10C292f` |
| Implementation (shared) | `0xCFEd6c4679297ea4889F8183bC057B4A86C64e46` |
| Beacon (shared) | `0x156d6dce9a4f6139a3406f1f021f1a4880de93a3` |
| Compliance (deny-list) | `0x53dBa7AaBDe774787A1F57236B235567dA8e14F4` |
| PauseManager | `0x9fc74Be63f3589485B2423984a7a0557e0CF700a` |

Other tickers (Binance announcement): SNDKB `0x3eE4dF61bd4F867E349BEaE8bFE07bc31b4850fb`,
CRCLB `0x80f3D493EBCe97e343c53D29a137942416B4ffC0`, MUB `0xcdf2f3e0fa43C47A6662a91C9E4a7C5f69762699`.

## Architecture

`SecurityToken` (proxy) -> BeaconProxy -> `SecuritiesToken` implementation.

- The proxy reads the implementation from the **shared beacon** on every call. One `upgradeTo`
  on the beacon changes the logic for **every** bStock at once. The beacon is `Ownable`
  (`upgradeTo`, `transferOwnership`, `renounceOwnership`).
- `SecuritiesToken` = `ERC8056BaseUpgradeable` + `AccessControlEnumerable` +
  `ComplianceClient` + `PauseManagerClient`.

## On-chain state (checked live)

| | NVDAB |
|---|---|
| `symbol()` | `NVDAB` |
| `decimals()` | 18 |
| `totalSupply()` (raw) | `1204235.23063767` tokens |
| `uiMultiplier()` | `1.000778223752807865` (1e18 = 1.0) |
| `supportsInterface(0xa60bf13d)` | true (EIP-8056 core) |
| `supportsInterface(0xd890fd71)` | true (balances ext: `balanceOfUI`, `totalSupplyUI`) |
| `pauseManager.isTokenPaused(token)` | false |

The multiplier is already > 1.0 from reinvested dividends, so collateral value is
`raw × uiMultiplier × priceUI` — not `raw × priceUI`.

## Transfer rules (what matters for escrow)

`_update()` on every transfer does, in order:

1. `_checkTokenIsPaused()` — reverts `TokenPaused()` if the PauseManager says the token is paused.
2. If `from != msg.sender && to != msg.sender`, checks `msg.sender` compliance.
3. Checks compliance of `from` (unless mint) and `to` (unless burn).

Compliance is `Compliance.sol`: a **deny-list** (per-token `blockedAddresses`) plus a global
sanctions list with an epoch counter. Unlisted addresses are compliant — verified by calling
`checkIsCompliant` on fresh random addresses, which returns without reverting. So a new escrow
contract can hold and transfer bStocks without being allowlisted.

Consequences:

- `transferFrom(borrower, escrow, x)` with `msg.sender == escrow` skips the `msg.sender` check
  and only checks `borrower` and `escrow`.
- If the token is paused, **every** transfer reverts, including repayment and seizure. A paused
  token freezes your loan resolution, not just user actions. Default settlement must tolerate a
  paused token (persist the claim, settle after unpause).
- A blocked/sanctioned borrower cannot repay. That becomes the lender's problem.

## Mint / burn

`mint(uint256)` and `burn(uint256)` are `onlyAdminOrIssuer` and act on `msg.sender` only. Gated by
`mintEnabled` / `burnEnabled`. Not usable by third parties; no `permit` (no EIP-2612 in the ABI).

## Multiplier

- `uiMultiplier()` is 18-dec fixed point; `toUIAmount(raw) = raw * m / 1e18`,
  `fromUIAmount(ui) = ui * 1e18 / m`. Round trip is lossy: `fromUIAmount(toUIAmount(x)) <= x`.
- Updates go through `setUIMultiplier(newM, effectiveAt)`, authorized to `DEFAULT_ADMIN_ROLE`
  or `ISSUER_ROLE`, and are bounded here to `1e9 <= m <= 1e27` with `effectiveAt <= now + 365d`
  (this contract does override `_validateMultiplier`, unlike the reference implementation).
- Pending changes can be overwritten and accelerated; monitor `UIMultiplierUpdated`.
- Every transfer also emits `TransferWithUIAmount(from, to, rawAmount, uiAmount)`. Index raw
  `Transfer` events, not both, or you double count.
- During corporate actions the CEX may pause deposits/withdrawals/conversions. That is platform
  side; the on-chain token itself only stops via the PauseManager.

## Files

- `token/src/SecuritiesToken.sol` — the actual implementation
- `token/src/scaledUIToken/ERC8056/*` — scaled UI amount base
- `token/src/scaledUIToken/compliance/*`, `pauseManager/*` — client libs
- `compliance/src/Compliance.sol`, `pause-manager/src/PauseManager.sol`
- `abi/NVDAB.json` — full ABI from the verified metadata
