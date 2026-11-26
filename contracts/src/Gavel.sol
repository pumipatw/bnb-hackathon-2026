// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { EIP712 } from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import { IERC20Metadata } from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { PullOracleConsumerStandard } from "pull-oracle-consumer/PullOracleConsumerStandard.sol";

interface IBStockLike is IERC20Metadata {
    /// @notice BEP-677 UI multiplier, 1e18 = 1.0x. Display scaling only; raw balances are canonical.
    function uiMultiplier() external view returns (uint256);
}

/**
 * @title  Gavel
 * @notice Fixed-rate, fixed-term lending against a basket of tokenized equities, one borrower and
 *         one lender per loan. Requests and quotes are EIP-712 messages signed off-chain; the chain
 *         only sees the fill.
 *
 *         The loan is maintained by an LTV guard, not a variable rate: if collateral value falls
 *         below the maintenance threshold, anyone may liquidate enough of the basket to restore the
 *         initial LTV, taking a bonus. Liquidation is partial by default, so a borrower loses a
 *         slice rather than the whole position. If the debt is small relative to the basket the
 *         liquidation closes the loan outright.
 *
 *         At maturity the borrower repays principal plus full-tenor interest, prepays with a break
 *         fee, or defaults and the basket assigns to the lender. Every terminal move of collateral
 *         outside liquidation is a pull, so an issuer pause can delay settlement but not trap funds.
 */
contract Gavel is PullOracleConsumerStandard, EIP712, ReentrancyGuard, Ownable {
    using SafeERC20 for IERC20;
    using ECDSA for bytes32;

    // ---------------------------------------------------------------- constants

    uint16 public constant BPS = 10_000;
    /// @notice Share of unearned interest charged when the borrower prepays.
    uint16 public constant BREAK_FEE_BPS = 2_500;
    uint256 public constant YEAR = 365 days;

    bytes32 public constant REQUEST_TYPEHASH = keccak256(
        "Request(address borrower,address[] tokens,uint256[] amounts,uint96 principal,uint64 tenor,uint64 quoteDeadline,uint256 nonce)"
    );

    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(address lender,bytes32 requestHash,uint96 maxPrincipal,uint16 aprBps,uint16 takeBps,uint64 expiry)"
    );

    // ------------------------------------------------------------------- types

    enum Status {
        Funded, // principal disbursed, term running
        Repaid, // repaid at or after maturity
        ClosedEarly, // prepaid during the term
        Defaulted, // unrepaid past maturity + grace, collateral assigns
        Liquidated // collateral seized by a keeper after an LTV breach
    }

    struct Asset {
        address token;
        uint256 amount; // raw token units, never UI-scaled units
    }

    /// @notice Signed by the borrower. Basket order is significant.
    struct Request {
        address borrower;
        address[] tokens;
        uint256[] amounts;
        uint96 principal;
        uint64 tenor;
        uint64 quoteDeadline;
        uint256 nonce;
    }

    /// @notice Signed by the lender. Bound to one request hash, so it cannot be replayed elsewhere.
    struct Quote {
        address lender;
        bytes32 requestHash;
        uint96 maxPrincipal;
        uint16 aprBps;
        /// @dev the lender's valuation of the basket on default, informational only
        uint16 takeBps;
        uint64 expiry;
    }

    struct Loan {
        address borrower;
        address lender;
        uint96 principal; // outstanding principal, reduced by liquidation
        uint16 aprBps;
        uint16 takeBps;
        uint64 start; // last interest checkpoint
        uint64 maturity;
        Status status;
        bool collateralClaimed;
        bool exists;
        uint256 accrued; // interest accrued up to `start`
    }

    // ------------------------------------------------------------------- state

    IERC20 public immutable currency;
    uint64 public immutable gracePeriod;

    address public immutable oracleSigner;
    /// @notice Initial LTV ceiling at fill, and the target LTV a liquidation restores.
    uint16 public immutable maxLtvBps;
    /// @notice LTV at which liquidation becomes possible. Must exceed maxLtvBps.
    uint16 public immutable maintenanceLtvBps;
    /// @notice Keeper's discount, taken in collateral.
    uint16 public immutable liquidationBonusBps;

    mapping(address => bytes4) public feedOf;
    /// @notice Earliest Atlas timestamp accepted for a token after a corporate action.
    /// @dev    Set by the issuer/owner before a split or reverse split. Until a price at or after
    ///         this timestamp exists, fills and liquidations for the token revert.
    mapping(address => uint64) public feedEpoch;
    mapping(bytes32 => bool) public filled;
    mapping(bytes32 => bool) public cancelled;

    uint256 public loanCount;
    mapping(uint256 => Loan) private _loans;
    mapping(uint256 => Asset[]) private _collateral;
    /// @dev Feed IDs are snapshotted at fill so owner feed rotation cannot reprice a live loan.
    mapping(uint256 => bytes4[]) private _loanFeeds;
    /// @dev Per-asset claim state so one paused/blocked token cannot freeze the whole basket.
    mapping(uint256 => mapping(uint256 => bool)) private _assetClaimed;
    /// @dev Borrower -> loan IDs, so clients do not have to scan the global loan list.
    mapping(address => uint256[]) private _borrowerLoans;

    // ------------------------------------------------------------------ events

    event Filled(
        uint256 indexed loanId,
        bytes32 indexed requestHash,
        address indexed borrower,
        address lender,
        uint96 principal,
        uint16 aprBps,
        uint64 maturity
    );
    event RequestCancelled(bytes32 indexed requestHash, address indexed borrower);
    event Repaid(uint256 indexed loanId, uint256 principal, uint256 interest);
    event ClosedEarly(uint256 indexed loanId, uint256 accrued, uint256 breakFee, uint256 payoff);
    event Liquidated(uint256 indexed loanId, address indexed liquidator, uint256 repaid, uint256 seized);
    event LiquidatedAsset(uint256 indexed loanId, address indexed token, uint256 amount);
    event CollateralSkipped(uint256 indexed loanId, address indexed token, uint256 amount);
    event Defaulted(uint256 indexed loanId, address indexed lender);
    event CollateralClaimed(uint256 indexed loanId, address indexed to);
    event CollateralAssetClaimed(
        uint256 indexed loanId, uint256 indexed index, address indexed token, address to, uint256 amount
    );
    event FeedSet(address indexed token, bytes4 indexed feedId);
    event FeedEpochSet(address indexed token, uint64 indexed effectiveAt);

    // ----------------------------------------------------------------- errors

    error NotBorrower();
    error WrongStatus();
    error BadBasket();
    error BadTerms();
    error QuoteExpired();
    error QuotingClosed();
    error UnderSize();
    error BadSignature();
    error AlreadyUsed();
    error NotMatured();
    error Matured();
    error GraceNotElapsed();
    error NothingToClaim();
    error FeedNotSet(address token);
    error LtvTooHigh(uint256 principal18, uint256 collateral18);
    error NotLiquidatable();
    error Dust();
    error PriceBeforeEpoch(address token, uint256 priceTs, uint256 epoch);
    error BadPrice(address token);
    error UnsupportedToken(address token);
    error TransferFailed(address token);
    error BadAssetIndex();

    // ------------------------------------------------------------- constructor

    constructor(
        IERC20 currency_,
        uint64 gracePeriod_,
        address oracleSigner_,
        uint16 maxLtvBps_,
        uint16 maintenanceLtvBps_,
        uint16 liquidationBonusBps_
    ) EIP712("Gavel", "1") Ownable(msg.sender) {
        require(address(currency_) != address(0), "currency");
        require(oracleSigner_ != address(0), "oracle signer");
        require(maxLtvBps_ > 0 && maxLtvBps_ < maintenanceLtvBps_ && maintenanceLtvBps_ <= BPS, "ltv");
        require(liquidationBonusBps_ > 0, "bonus");
        // the restore-to-maxLtv solve must be well defined
        require(uint256(BPS + liquidationBonusBps_) * maxLtvBps_ < uint256(BPS) * BPS, "bonus too high");

        currency = currency_;
        gracePeriod = gracePeriod_;
        oracleSigner = oracleSigner_;
        maxLtvBps = maxLtvBps_;
        maintenanceLtvBps = maintenanceLtvBps_;
        liquidationBonusBps = liquidationBonusBps_;
    }

    /**
     * @notice Register the Atlas feed used to value a collateral token.
     * @dev    Every collateral token must have a feed, otherwise fill reverts.
     */
    function setFeed(address token, bytes4 feedId) external onlyOwner {
        feedOf[token] = feedId;
        emit FeedSet(token, feedId);
    }

    /**
     * @notice Require Atlas prices for `token` to be at or after a corporate-action timestamp.
     * @dev    Set this to the effective timestamp of a split/reverse split before the market price
     *         and the bStock `uiMultiplier` can disagree. Fills and liquidations revert until the
     *         oracle has a matching post-action price. Setting 0 disables the check.
     */
    function setFeedEpoch(address token, uint64 effectiveAt) external onlyOwner {
        feedEpoch[token] = effectiveAt;
        emit FeedEpochSet(token, effectiveAt);
    }

    // -------------------------------------------------------------------- fill

    /**
     * @notice Fund a loan from a signed request and a signed quote.
     * @dev    Borrower-only: selecting the winning quote is the borrower's decision, and a
     *         permissionless fill would let any lender force its own quote onto a borrower who
     *         signed the request.
     */
    function fill(Request calldata req, bytes calldata borrowerSig, Quote calldata q, bytes calldata lenderSig)
        external
        nonReentrant
        returns (uint256 loanId)
    {
        if (msg.sender != req.borrower) revert NotBorrower();
        if (req.tokens.length == 0 || req.tokens.length != req.amounts.length) revert BadBasket();
        if (req.principal == 0 || req.tenor == 0) revert BadTerms();
        if (block.timestamp > req.quoteDeadline) revert QuotingClosed();

        bytes32 reqHash = hashRequest(req);
        if (filled[reqHash] || cancelled[reqHash]) revert AlreadyUsed();
        if (_recover(reqHash, borrowerSig) != req.borrower) revert BadSignature();

        if (q.requestHash != reqHash) revert BadSignature();
        if (q.maxPrincipal < req.principal) revert UnderSize();
        if (q.aprBps == 0 || q.takeBps == 0 || q.takeBps > BPS) revert BadTerms();
        if (block.timestamp > q.expiry) revert QuoteExpired();
        if (_recover(hashQuote(q), lenderSig) != q.lender) revert BadSignature();
        if (q.lender == address(0) || q.lender == req.borrower) revert BadTerms();

        // Snapshot the feed for each token. Active loans keep these IDs even if the owner rotates
        // feeds later, so a compromised owner cannot reprice an existing basket.
        bytes4[] memory feedIds = new bytes4[](req.tokens.length);
        for (uint256 i; i < req.tokens.length; ++i) {
            bytes4 id = feedOf[req.tokens[i]];
            if (id == bytes4(0)) revert FeedNotSet(req.tokens[i]);
            feedIds[i] = id;
        }

        // Verify the Atlas payload appended to calldata and enforce the initial LTV.
        uint256 value = _basketValue(req.tokens, req.amounts, feedIds);
        if (_to18(req.principal) * BPS > uint256(maxLtvBps) * value) {
            revert LtvTooHigh(_to18(req.principal), value);
        }

        filled[reqHash] = true;

        loanId = ++loanCount;
        Loan storage l = _loans[loanId];
        l.borrower = req.borrower;
        l.lender = q.lender;
        l.principal = req.principal;
        l.aprBps = q.aprBps;
        l.takeBps = q.takeBps;
        l.start = uint64(block.timestamp);
        l.maturity = l.start + req.tenor;
        l.status = Status.Funded;
        l.exists = true;
        _loanFeeds[loanId] = feedIds;
        _borrowerLoans[req.borrower].push(loanId);

        for (uint256 i; i < req.tokens.length; ++i) {
            if (req.amounts[i] == 0) revert BadBasket();
            _collateral[loanId].push(Asset({ token: req.tokens[i], amount: req.amounts[i] }));
            // Reject fee-on-transfer collateral: recording the nominal amount would create a
            // contract-wide shortfall if the token delivers less than requested.
            uint256 before = IERC20(req.tokens[i]).balanceOf(address(this));
            IERC20(req.tokens[i]).safeTransferFrom(req.borrower, address(this), req.amounts[i]);
            if (IERC20(req.tokens[i]).balanceOf(address(this)) - before != req.amounts[i]) {
                revert UnsupportedToken(req.tokens[i]);
            }
        }

        _pullExact(currency, q.lender, req.principal);
        _pushExact(currency, req.borrower, req.principal);

        emit Filled(loanId, reqHash, req.borrower, q.lender, req.principal, q.aprBps, l.maturity);
    }

    /**
     * @notice Withdraw an unfilled request. Only the borrower who signed it may cancel.
     */
    function cancelRequest(Request calldata req, bytes calldata borrowerSig) external {
        if (msg.sender != req.borrower) revert NotBorrower();
        bytes32 reqHash = hashRequest(req);
        if (_recover(reqHash, borrowerSig) != req.borrower) revert BadSignature();
        if (filled[reqHash]) revert AlreadyUsed();
        cancelled[reqHash] = true;
        emit RequestCancelled(reqHash, req.borrower);
    }

    // ------------------------------------------------------------- liquidation

    /**
     * @notice Seize enough collateral to restore the initial LTV, paying the keeper a bonus.
     * @dev    Permissionless and partial by default. The keeper repays `repaid` of the debt to the
     *         lender and receives collateral worth `repaid * (1 + bonus)`, scaled pro-rata across
     *         the basket. If the debt is small relative to the basket, repayment is capped at the
     *         debt and the loan closes. `seized` is the 18-decimal USD value actually transferred;
     *         per-asset raw amounts are emitted in `LiquidatedAsset`.
     *
     *         Prices come from the Atlas payload appended to this call, so a keeper must build the
     *         transaction through the consumer SDK.
     */
    function liquidate(uint256 loanId) external nonReentrant returns (uint256 repaid, uint256 seized) {
        Loan storage l = _loans[loanId];
        if (!l.exists || l.status != Status.Funded) revert WrongStatus();

        uint256 debt = _sync(l);
        Asset[] storage assets = _collateral[loanId];
        bytes4[] memory feedIds = _loanFeeds[loanId];
        if (feedIds.length != assets.length) revert BadBasket();

        address[] memory tokens = new address[](assets.length);
        uint256[] memory amounts = new uint256[](assets.length);
        for (uint256 i; i < assets.length; ++i) {
            tokens[i] = assets[i].token;
            amounts[i] = assets[i].amount;
        }

        uint256[] memory prices = _verifiedPrices(tokens, feedIds);
        uint256 value = _valueWithPrices(tokens, amounts, prices);
        if (value == 0) revert NotLiquidatable();

        // debt is in currency decimals; value is 18-decimal USD
        uint256 debt18 = _to18(debt);
        if (debt18 * BPS <= uint256(maintenanceLtvBps) * value) revert NotLiquidatable();

        // solve for the repayment that brings the position back to maxLtv, in 18 decimals
        uint256 num = uint256(BPS) * (debt18 * BPS - value * maxLtvBps);
        uint256 den = uint256(BPS) * BPS - uint256(BPS + liquidationBonusBps) * maxLtvBps;
        uint256 repaid18 = num / den;

        bool full = repaid18 >= debt18;
        if (full) repaid18 = debt18;

        // collateral handed over, as a fraction of the basket
        uint256 seizeValue = (repaid18 * (BPS + liquidationBonusBps)) / BPS;
        uint256 fraction = full ? 1e18 : Math.min(1e18, (seizeValue * 1e18) / value);

        // Attempt each asset independently. A paused or blocklisted token cannot freeze the rest
        // of the basket; the keeper only pays for the value actually received.
        bool allTransferred = true;
        uint256 seizedRaw;
        uint256 actualSeizeValue18;
        for (uint256 i; i < assets.length; ++i) {
            uint256 take = (assets[i].amount * fraction) / 1e18;
            if (take == 0) continue;
            if (_tryTransfer(assets[i].token, msg.sender, take)) {
                assets[i].amount -= take;
                seizedRaw += take;
                actualSeizeValue18 += _valueAmount(tokens[i], take, prices[i]);
                if (assets[i].amount == 0) _assetClaimed[loanId][i] = true;
                emit LiquidatedAsset(loanId, assets[i].token, take);
            } else {
                allTransferred = false;
                emit CollateralSkipped(loanId, assets[i].token, take);
            }
        }
        if (seizedRaw == 0) revert Dust();

        // Normally the keeper pays the solved amount for the whole pro-rata slice. If a token was
        // skipped, pay only for the value actually received so the keeper is not overcharged and
        // the loan stays open for the remaining collateral.
        uint256 pay18;
        if (allTransferred) {
            pay18 = repaid18;
            if (full) pay18 = debt18;
        } else {
            pay18 = (actualSeizeValue18 * BPS) / (BPS + liquidationBonusBps);
            if (pay18 > debt18) pay18 = debt18;
        }
        repaid = _from18(pay18);
        if (repaid == 0) revert Dust();

        _pullExact(currency, msg.sender, repaid);
        _pushExact(currency, l.lender, repaid);

        // apply repayment: interest first, then principal
        uint256 toInterest = repaid < l.accrued ? repaid : l.accrued;
        l.accrued -= toInterest;
        l.principal -= uint96(repaid - toInterest);
        l.start = uint64(block.timestamp);

        if ((allTransferred && full) || (l.principal == 0 && l.accrued == 0)) {
            l.status = Status.Liquidated;
        }
        _refreshCollateralClaimed(l, loanId);

        // Report the aggregate as 18-decimal USD. Raw per-asset amounts differ in decimals and are
        // emitted separately via LiquidatedAsset.
        seized = actualSeizeValue18;
        emit Liquidated(loanId, msg.sender, repaid, seized);
    }

    // ---------------------------------------------------------------- lifecycle

    /**
     * @notice Repay at or after maturity: principal plus interest for the full tenor.
     */
    function repay(uint256 loanId) external nonReentrant returns (uint256 interest) {
        Loan storage l = _loans[loanId];
        if (!l.exists || l.status != Status.Funded) revert WrongStatus();
        if (block.timestamp < l.maturity) revert NotMatured();

        uint256 debt = _sync(l);
        interest = debt - l.principal;
        l.status = Status.Repaid;

        _pullExact(currency, msg.sender, debt);
        _pushExact(currency, l.lender, debt);
        emit Repaid(loanId, l.principal, interest);
    }

    /**
     * @notice Prepay during the term: debt + 25% of the unearned interest.
     */
    function closeEarly(uint256 loanId) external nonReentrant returns (uint256 payoff) {
        Loan storage l = _loans[loanId];
        if (!l.exists || l.status != Status.Funded) revert WrongStatus();
        if (block.timestamp >= l.maturity) revert Matured();

        uint256 debt = _sync(l);
        uint256 unearned = _interest(l.principal, l.aprBps, uint64(block.timestamp), l.maturity);
        payoff = debt + (unearned * BREAK_FEE_BPS) / BPS;
        l.status = Status.ClosedEarly;

        _pullExact(currency, msg.sender, payoff);
        _pushExact(currency, l.lender, payoff);
        emit ClosedEarly(loanId, debt - l.principal, payoff - debt, payoff);
    }

    /**
     * @notice Mark an unrepaid loan as defaulted, after maturity + grace. Permissionless.
     */
    function markDefault(uint256 loanId) external {
        Loan storage l = _loans[loanId];
        if (!l.exists || l.status != Status.Funded) revert WrongStatus();
        if (block.timestamp < uint256(l.maturity) + gracePeriod) revert GraceNotElapsed();

        l.status = Status.Defaulted;
        emit Defaulted(loanId, l.lender);
    }

    /**
     * @notice Withdraw every transferable collateral asset after settlement.
     * @dev    Assets are claimed independently. A paused or blocklisted token no longer blocks the
     *         rest of the basket; call {claimCollateralAsset} for the remaining index later.
     */
    function claimCollateral(uint256 loanId) external nonReentrant {
        _claimCollateral(loanId, type(uint256).max);
    }

    /// @notice Claim one collateral asset by index, for recovery from a blocked sibling asset.
    function claimCollateralAsset(uint256 loanId, uint256 index) external nonReentrant {
        _claimCollateral(loanId, index);
    }

    function _claimCollateral(uint256 loanId, uint256 onlyIndex) internal {
        Loan storage l = _loans[loanId];
        if (!l.exists || l.collateralClaimed) revert NothingToClaim();

        address to = _collateralRecipient(l);
        if (to == address(0)) revert WrongStatus();

        Asset[] storage assets = _collateral[loanId];
        if (onlyIndex != type(uint256).max && onlyIndex >= assets.length) revert BadAssetIndex();

        uint256 claimed;
        for (uint256 i; i < assets.length; ++i) {
            if (onlyIndex != type(uint256).max && i != onlyIndex) continue;
            if (_assetClaimed[loanId][i]) continue;

            uint256 amount = assets[i].amount;
            if (amount == 0) {
                _assetClaimed[loanId][i] = true;
                continue;
            }

            if (_tryTransfer(assets[i].token, to, amount)) {
                assets[i].amount = 0;
                _assetClaimed[loanId][i] = true;
                ++claimed;
                emit CollateralAssetClaimed(loanId, i, assets[i].token, to, amount);
            } else if (onlyIndex != type(uint256).max) {
                revert TransferFailed(assets[i].token);
            }
        }

        // A batch claim with every remaining asset blocked should surface the failure instead of
        // silently succeeding. A single-asset claim already reverted above.
        if (claimed == 0 && onlyIndex == type(uint256).max && !_allClaimed(loanId)) {
            revert TransferFailed(assets.length == 0 ? address(0) : assets[0].token);
        }

        _refreshCollateralClaimed(l, loanId);
        if (claimed > 0) emit CollateralClaimed(loanId, to);
    }

    function _collateralRecipient(Loan storage l) internal view returns (address) {
        if (l.status == Status.Repaid || l.status == Status.ClosedEarly || l.status == Status.Liquidated) {
            return l.borrower;
        }
        if (l.status == Status.Defaulted) return l.lender;
        return address(0);
    }

    function _allClaimed(uint256 loanId) internal view returns (bool) {
        Asset[] storage assets = _collateral[loanId];
        for (uint256 i; i < assets.length; ++i) {
            if (assets[i].amount > 0 && !_assetClaimed[loanId][i]) return false;
        }
        return true;
    }

    function _refreshCollateralClaimed(Loan storage l, uint256 loanId) internal {
        l.collateralClaimed = _allClaimed(loanId);
    }

    /// @dev Best-effort transfer used by recovery paths. A paused/blocklisted token must not revert
    ///      the whole basket, so the caller decides how to continue.
    function _tryTransfer(address token, address to, uint256 amount) internal returns (bool) {
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20.transfer, (to, amount)));
        return ok && (ret.length == 0 || abi.decode(ret, (bool)));
    }

    /// @dev Pull through the contract and require the exact amount to arrive. Rejects
    ///      fee-on-transfer/rebasing settlement currencies instead of settling nominally.
    function _pullExact(IERC20 token, address from, uint256 amount) internal {
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(from, address(this), amount);
        if (token.balanceOf(address(this)) - before != amount) revert UnsupportedToken(address(token));
    }

    /// @dev Push and require the recipient's balance to increase by exactly the nominal amount.
    function _pushExact(IERC20 token, address to, uint256 amount) internal {
        uint256 before = token.balanceOf(to);
        token.safeTransfer(to, amount);
        if (token.balanceOf(to) - before != amount) revert UnsupportedToken(address(token));
    }

    // ------------------------------------------------------------------- views

    function loanOf(uint256 loanId)
        external
        view
        returns (
            address borrower,
            address lender,
            uint96 principal,
            uint16 aprBps,
            uint16 takeBps,
            uint64 start,
            uint64 maturity,
            Status status,
            bool collateralClaimed,
            uint256 accrued
        )
    {
        Loan storage l = _loans[loanId];
        if (!l.exists) revert NothingToClaim();
        return (
            l.borrower,
            l.lender,
            l.principal,
            l.aprBps,
            l.takeBps,
            l.start,
            l.maturity,
            l.status,
            l.collateralClaimed,
            l.accrued
        );
    }

    function collateralOf(uint256 loanId) external view returns (Asset[] memory) {
        return _collateral[loanId];
    }

    function loansOf(address borrower) external view returns (uint256[] memory) {
        return _borrowerLoans[borrower];
    }

    function feedsOf(uint256 loanId) external view returns (bytes4[] memory) {
        return _loanFeeds[loanId];
    }

    function assetClaimed(uint256 loanId, uint256 index) external view returns (bool) {
        return _assetClaimed[loanId][index];
    }

    /// @notice Outstanding debt right now, including interest up to `min(now, maturity)`.
    /// @dev Returns zero for settled/closed loans. `payoffPreview` is the view to use while a
    ///      loan is live because it includes the early-close break fee.
    function debtOf(uint256 loanId) public view returns (uint256) {
        Loan storage l = _loans[loanId];
        if (!l.exists) return 0;
        if (l.status == Status.Repaid || l.status == Status.ClosedEarly || l.status == Status.Liquidated) {
            return 0;
        }
        uint64 nowTs = uint64(block.timestamp);
        uint64 end = nowTs < l.maturity ? nowTs : l.maturity;
        return uint256(l.principal) + l.accrued + _interest(l.principal, l.aprBps, l.start, end);
    }

    /// @notice What the borrower would pay now, and what they would pay if they waited.
    function payoffPreview(uint256 loanId)
        external
        view
        returns (uint256 accrued_, uint256 payoffNow, uint256 payoffAtMaturity)
    {
        Loan storage l = _loans[loanId];
        if (!l.exists || l.status != Status.Funded) return (0, 0, 0);

        uint64 nowTs = uint64(block.timestamp);
        uint64 end = nowTs < l.maturity ? nowTs : l.maturity;
        uint256 pending = _interest(l.principal, l.aprBps, l.start, end);

        accrued_ = l.accrued + pending;
        uint256 debt = uint256(l.principal) + accrued_;
        uint256 full = l.accrued + _interest(l.principal, l.aprBps, l.start, l.maturity);
        uint256 fee =
            nowTs < l.maturity ? (_interest(l.principal, l.aprBps, nowTs, l.maturity) * BREAK_FEE_BPS) / BPS : 0;

        payoffNow = debt + fee;
        payoffAtMaturity = uint256(l.principal) + full;
    }

    // -------------------------------------------------------------- EIP-712

    function hashRequest(Request calldata req) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                REQUEST_TYPEHASH,
                req.borrower,
                _hashAddressArray(req.tokens),
                _hashUintArray(req.amounts),
                req.principal,
                req.tenor,
                req.quoteDeadline,
                req.nonce
            )
        );
    }

    function hashQuote(Quote calldata q) public pure returns (bytes32) {
        return
            keccak256(
                abi.encode(QUOTE_TYPEHASH, q.lender, q.requestHash, q.maxPrincipal, q.aprBps, q.takeBps, q.expiry)
            );
    }

    function digest(bytes32 structHash) external view returns (bytes32) {
        return _hashTypedDataV4(structHash);
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // ---------------------------------------------------------------- internal

    /// @dev Account interest up to `min(now, maturity)` and return the outstanding debt.
    function _sync(Loan storage l) internal returns (uint256 debt) {
        uint64 nowTs = uint64(block.timestamp);
        uint64 end = nowTs < l.maturity ? nowTs : l.maturity;
        if (end > l.start) {
            l.accrued += _interest(l.principal, l.aprBps, l.start, end);
            l.start = end;
        }
        debt = uint256(l.principal) + l.accrued;
    }

    /**
     * @notice Value a basket with Atlas prices using the feed IDs snapshotted for the loan.
     * @dev    Pull oracle: the payload is appended to the call by the client SDK, so prices exist
     *         only for the duration of the transaction. One signature covers every package.
     *
     *         value18 = raw * uiMultiplier * price / (1e18 * 10^decimals)
     */
    function _basketValue(address[] memory tokens, uint256[] memory amounts, bytes4[] memory feedIds)
        internal
        view
        returns (uint256)
    {
        return _valueWithPrices(tokens, amounts, _verifiedPrices(tokens, feedIds));
    }

    /// @dev Verify the Atlas payload and enforce each token's corporate-action epoch.
    ///      The aggregate timestamps are returned by the consumer and must not be discarded: a
    ///      post-split multiplier combined with a pre-split price values the same raw balance in
    ///      two different economic epochs.
    function _verifiedPrices(address[] memory tokens, bytes4[] memory feedIds)
        internal
        view
        returns (uint256[] memory prices)
    {
        uint256 n = tokens.length;
        if (feedIds.length != n) revert BadBasket();

        uint256[] memory timestamps;
        (prices, timestamps) = _getVerifiedFeedDataBatch(feedIds);

        for (uint256 i; i < n; ++i) {
            uint64 epoch = feedEpoch[tokens[i]];
            if (epoch != 0 && timestamps[i] < epoch) {
                revert PriceBeforeEpoch(tokens[i], timestamps[i], epoch);
            }
            if (prices[i] == 0) revert BadPrice(tokens[i]);
        }
    }

    function _valueWithPrices(address[] memory tokens, uint256[] memory amounts, uint256[] memory prices)
        internal
        view
        returns (uint256 value18)
    {
        for (uint256 i; i < tokens.length; ++i) {
            if (amounts[i] == 0) continue;
            value18 += _valueAmount(tokens[i], amounts[i], prices[i]);
        }
    }

    function _valueAmount(address token, uint256 amount, uint256 price) internal view returns (uint256) {
        uint256 multiplier = IBStockLike(token).uiMultiplier();
        uint256 decimals = IBStockLike(token).decimals();
        return Math.mulDiv(amount, multiplier * price, 1e18 * (10 ** decimals));
    }

    function _to18(uint256 amount) internal view returns (uint256) {
        uint8 d = IERC20Metadata(address(currency)).decimals();
        if (d <= 18) return amount * (10 ** (18 - uint256(d)));
        return amount / (10 ** (uint256(d) - 18));
    }

    function _from18(uint256 amount18) internal view returns (uint256) {
        uint8 d = IERC20Metadata(address(currency)).decimals();
        if (d <= 18) return amount18 / (10 ** (18 - uint256(d)));
        return amount18 * (10 ** (uint256(d) - 18));
    }

    function _isAuthorizedSigner(address recoveredSigner) internal view override returns (bool) {
        return recoveredSigner == oracleSigner;
    }

    function _recover(bytes32 structHash, bytes calldata signature) internal view returns (address) {
        return _hashTypedDataV4(structHash).recover(signature);
    }

    /// @dev EIP-712 array encoding: keccak256 of the concatenated 32-byte element encodings.
    function _hashAddressArray(address[] calldata arr) internal pure returns (bytes32) {
        bytes memory buf = new bytes(arr.length * 32);
        for (uint256 i; i < arr.length; ++i) {
            bytes32 word = bytes32(uint256(uint160(arr[i])));
            assembly {
                mstore(add(add(buf, 0x20), mul(i, 0x20)), word)
            }
        }
        return keccak256(buf);
    }

    function _hashUintArray(uint256[] calldata arr) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(arr));
    }

    function _interest(uint256 principal, uint16 aprBps, uint64 from, uint64 to) internal pure returns (uint256) {
        if (to <= from) return 0;
        return (principal * aprBps * (to - from)) / (uint256(BPS) * YEAR);
    }
}
