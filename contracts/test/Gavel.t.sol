// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import { Test } from "forge-std/Test.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import { Gavel } from "../src/Gavel.sol";
import { MockERC20 } from "../src/mocks/MockERC20.sol";
import { MockBStock } from "../src/mocks/MockBStock.sol";
import { MockFeeBStock } from "../src/mocks/MockFeeBStock.sol";

contract GavelTest is Test {
    Gavel internal gavel;
    MockERC20 internal usdt;
    MockBStock internal nvdab;
    MockBStock internal tslab;
    MockBStock internal msftb;

    uint256 internal constant BORROWER_PK = 0xB0B;
    uint256 internal constant LENDER_A_PK = 0xA11CE;
    uint256 internal constant LENDER_B_PK = 0xB0B2;
    uint256 internal constant ORACLE_PK = 0x0AC1E;

    address internal borrower;
    address internal lenderA;
    address internal lenderB;
    address internal oracleSigner;
    address internal keeper;

    bytes4 internal constant NVDAB_FEED = 0x00000001;
    bytes4 internal constant TSLAB_FEED = 0x00000002;

    // prices that value the basket at ~$922k, so 600k sits at ~65% LTV
    uint256 internal constant NVDAB_PX = 260e18;
    uint256 internal constant TSLAB_PX = 460e18;

    uint96 internal constant PRINCIPAL = 600_000e6;
    uint64 internal constant TENOR = 30 days;
    uint16 internal constant APR = 1_380; // 13.80%
    uint16 internal constant TAKE = 9_200; // 92%

    uint256 internal constant NVDAB_QTY = 2_400e18;
    uint256 internal constant TSLAB_QTY = 700e18;

    function setUp() public {
        borrower = vm.addr(BORROWER_PK);
        lenderA = vm.addr(LENDER_A_PK);
        lenderB = vm.addr(LENDER_B_PK);
        oracleSigner = vm.addr(ORACLE_PK);
        keeper = makeAddr("keeper");

        usdt = new MockERC20("Tether", "USDT", 6);
        nvdab = new MockBStock("NVIDIA", "NVDAB");
        tslab = new MockBStock("Tesla", "TSLAB");
        msftb = new MockBStock("Microsoft", "MSFTB");

        gavel = new Gavel(IERC20(address(usdt)), 0, oracleSigner, 6_500, 8_000, 800);
        gavel.setFeed(address(nvdab), NVDAB_FEED);
        gavel.setFeed(address(tslab), TSLAB_FEED);

        nvdab.mint(borrower, NVDAB_QTY);
        tslab.mint(borrower, TSLAB_QTY);

        usdt.mint(lenderA, 10_000_000e6);
        usdt.mint(lenderB, 10_000_000e6);
        usdt.mint(borrower, 10_000_000e6);
        usdt.mint(keeper, 10_000_000e6);

        vm.startPrank(borrower);
        nvdab.approve(address(gavel), type(uint256).max);
        tslab.approve(address(gavel), type(uint256).max);
        usdt.approve(address(gavel), type(uint256).max);
        vm.stopPrank();

        vm.prank(lenderA);
        usdt.approve(address(gavel), type(uint256).max);
        vm.prank(lenderB);
        usdt.approve(address(gavel), type(uint256).max);
        vm.prank(keeper);
        usdt.approve(address(gavel), type(uint256).max);
    }

    // -------------------------------------------------------------- helpers

    uint256 internal fillNonce;

    function _request() internal view returns (Gavel.Request memory r) {
        return _requestWithNonce(1);
    }

    function _requestWithNonce(uint256 nonce) internal view returns (Gavel.Request memory r) {
        address[] memory tokens = new address[](2);
        uint256[] memory amounts = new uint256[](2);
        tokens[0] = address(nvdab);
        amounts[0] = NVDAB_QTY;
        tokens[1] = address(tslab);
        amounts[1] = TSLAB_QTY;

        r = Gavel.Request({
            borrower: borrower,
            tokens: tokens,
            amounts: amounts,
            principal: PRINCIPAL,
            tenor: TENOR,
            quoteDeadline: uint64(block.timestamp + 1 hours),
            nonce: nonce
        });
    }

    function _signRequest(Gavel.Request memory r, uint256 pk) internal view returns (bytes memory) {
        (uint8 v, bytes32 rs, bytes32 s) = vm.sign(pk, gavel.digest(gavel.hashRequest(r)));
        return abi.encodePacked(rs, s, v);
    }

    function _signQuote(Gavel.Quote memory q, uint256 pk) internal view returns (bytes memory) {
        (uint8 v, bytes32 rs, bytes32 s) = vm.sign(pk, gavel.digest(gavel.hashQuote(q)));
        return abi.encodePacked(rs, s, v);
    }

    function _quoteFor(Gavel.Request memory r, address lender, uint16 apr)
        internal
        view
        returns (Gavel.Quote memory q)
    {
        q = Gavel.Quote({
            lender: lender,
            requestHash: gavel.hashRequest(r),
            maxPrincipal: r.principal,
            aprBps: apr,
            takeBps: TAKE,
            expiry: uint64(block.timestamp + 1 days)
        });
    }

    /// @dev Builds the Atlas trailing payload: [packages][count][sig][0x7096]
    function _payload(uint256 nvdabPx, uint256 tslabPx, uint256 ts) internal view returns (bytes memory) {
        bytes memory packages =
            abi.encodePacked(NVDAB_FEED, uint80(nvdabPx), uint48(ts), TSLAB_FEED, uint80(tslabPx), uint48(ts));
        bytes memory signedPart = abi.encodePacked(packages, uint8(2));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ORACLE_PK, keccak256(signedPart));
        return abi.encodePacked(signedPart, r, s, v, bytes2(0x7096));
    }

    function _onePayload(bytes4 feedId, uint256 price, uint256 ts) internal view returns (bytes memory) {
        bytes memory packages = abi.encodePacked(feedId, uint80(price), uint48(ts));
        bytes memory signedPart = abi.encodePacked(packages, uint8(1));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ORACLE_PK, keccak256(signedPart));
        return abi.encodePacked(signedPart, r, s, v, bytes2(0x7096));
    }

    function _tryFill(
        address caller,
        Gavel.Request memory r,
        bytes memory bSig,
        Gavel.Quote memory q,
        bytes memory lSig,
        bytes memory payload
    ) internal returns (bool ok, bytes memory ret) {
        bytes memory data = abi.encodePacked(abi.encodeCall(Gavel.fill, (r, bSig, q, lSig)), payload);
        vm.prank(caller);
        (ok, ret) = address(gavel).call(data);
    }

    function _sel(bytes memory ret) internal pure returns (bytes4 s) {
        if (ret.length < 4) return bytes4(0);
        assembly {
            s := mload(add(ret, 32))
        }
    }

    function _funded() internal returns (uint256 id) {
        Gavel.Request memory r = _requestWithNonce(++fillNonce);
        Gavel.Quote memory q = _quoteFor(r, lenderA, APR);
        (bool ok, bytes memory ret) = _tryFill(
            borrower,
            r,
            _signRequest(r, BORROWER_PK),
            q,
            _signQuote(q, LENDER_A_PK),
            _payload(NVDAB_PX, TSLAB_PX, block.timestamp)
        );
        require(ok, "fill failed");
        id = abi.decode(ret, (uint256));
    }

    function _tryLiquidate(address who, uint256 id, bytes memory payload) internal returns (bool ok, bytes memory ret) {
        bytes memory data = abi.encodePacked(abi.encodeCall(Gavel.liquidate, (id)), payload);
        vm.prank(who);
        (ok, ret) = address(gavel).call(data);
    }

    function _interest(uint256 principal, uint16 apr, uint256 dt) internal pure returns (uint256) {
        return (principal * apr * dt) / (uint256(10_000) * 365 days);
    }

    // ---------------------------------------------------------------- tests

    function test_FillEscrowsAndDisburses() public {
        Gavel.Request memory r = _request();
        Gavel.Quote memory q = _quoteFor(r, lenderA, APR);

        uint256 borrowerBefore = usdt.balanceOf(borrower);
        (bool ok, bytes memory ret) = _tryFill(
            borrower,
            r,
            _signRequest(r, BORROWER_PK),
            q,
            _signQuote(q, LENDER_A_PK),
            _payload(NVDAB_PX, TSLAB_PX, block.timestamp)
        );
        assertTrue(ok);
        uint256 id = abi.decode(ret, (uint256));

        assertEq(nvdab.balanceOf(borrower), 0);
        assertEq(nvdab.balanceOf(address(gavel)), NVDAB_QTY);
        assertEq(tslab.balanceOf(address(gavel)), TSLAB_QTY);
        assertEq(usdt.balanceOf(borrower), borrowerBefore + PRINCIPAL);

        (address who, address lender, uint96 principal,,, uint64 start, uint64 maturity,,,) = gavel.loanOf(id);
        assertEq(who, borrower);
        assertEq(lender, lenderA);
        assertEq(principal, PRINCIPAL);
        assertEq(maturity, start + TENOR);
    }

    // --------------------------------------------------------------- oracle

    function test_FillWithoutOraclePayloadReverts() public {
        Gavel.Request memory r = _request();
        Gavel.Quote memory q = _quoteFor(r, lenderA, APR);

        (bool ok, bytes memory ret) =
            _tryFill(borrower, r, _signRequest(r, BORROWER_PK), q, _signQuote(q, LENDER_A_PK), "");
        assertFalse(ok);
        // no footer at all -> the marker check fails first
        assertEq(_sel(ret), bytes4(keccak256("InvalidMarker()")));
    }

    function test_FillRevertsAboveLtv() public {
        Gavel.Request memory r = _request();
        Gavel.Quote memory q = _quoteFor(r, lenderA, APR);

        // prices collapse: basket worth $310k against a $600k loan
        (bool ok, bytes memory ret) = _tryFill(
            borrower,
            r,
            _signRequest(r, BORROWER_PK),
            q,
            _signQuote(q, LENDER_A_PK),
            _payload(100e18, 100e18, block.timestamp)
        );
        assertFalse(ok);
        assertEq(_sel(ret), Gavel.LtvTooHigh.selector);
    }

    function test_FillRevertsWithoutFeed() public {
        msftb.mint(borrower, 100e18);
        vm.prank(borrower);
        msftb.approve(address(gavel), type(uint256).max);

        address[] memory tokens = new address[](1);
        uint256[] memory amounts = new uint256[](1);
        tokens[0] = address(msftb);
        amounts[0] = 100e18;

        Gavel.Request memory r = Gavel.Request({
            borrower: borrower,
            tokens: tokens,
            amounts: amounts,
            principal: 1_000e6,
            tenor: TENOR,
            quoteDeadline: uint64(block.timestamp + 1 hours),
            nonce: 1
        });
        Gavel.Quote memory q = _quoteFor(r, lenderA, APR);

        (bool ok, bytes memory ret) = _tryFill(
            borrower,
            r,
            _signRequest(r, BORROWER_PK),
            q,
            _signQuote(q, LENDER_A_PK),
            _onePayload(NVDAB_FEED, 100e18, block.timestamp)
        );
        assertFalse(ok);
        assertEq(_sel(ret), Gavel.FeedNotSet.selector);
    }

    function test_TamperedPriceReverts() public {
        Gavel.Request memory r = _request();
        Gavel.Quote memory q = _quoteFor(r, lenderA, APR);

        bytes memory payload = _payload(NVDAB_PX, TSLAB_PX, block.timestamp);
        payload[20] = bytes1(uint8(payload[20]) ^ 0x01); // flip a bit in the TSLAB package

        (bool ok,) = _tryFill(borrower, r, _signRequest(r, BORROWER_PK), q, _signQuote(q, LENDER_A_PK), payload);
        assertFalse(ok);
    }

    function test_StalePriceReverts() public {
        vm.warp(1_000_000);
        Gavel.Request memory r = _request();
        Gavel.Quote memory q = _quoteFor(r, lenderA, APR);

        // Atlas default freshness is 180s
        (bool ok, bytes memory ret) = _tryFill(
            borrower,
            r,
            _signRequest(r, BORROWER_PK),
            q,
            _signQuote(q, LENDER_A_PK),
            _payload(NVDAB_PX, TSLAB_PX, block.timestamp - 200)
        );
        assertFalse(ok);
        assertEq(_sel(ret), bytes4(keccak256("PriceFeedExpired(bytes4,uint256,uint256)")));
    }

    function test_OnlyOwnerSetsFeeds() public {
        vm.prank(borrower);
        vm.expectRevert();
        gavel.setFeed(address(msftb), 0x00000003);
    }

    // ---------------------------------------------------------------- quotes

    function test_OnlyBorrowerFills() public {
        Gavel.Request memory r = _request();
        Gavel.Quote memory q = _quoteFor(r, lenderA, APR);

        (bool ok, bytes memory ret) = _tryFill(
            lenderA,
            r,
            _signRequest(r, BORROWER_PK),
            q,
            _signQuote(q, LENDER_A_PK),
            _payload(NVDAB_PX, TSLAB_PX, block.timestamp)
        );
        assertFalse(ok);
        assertEq(_sel(ret), Gavel.NotBorrower.selector);
    }

    function test_UnderSizeQuoteReverts() public {
        Gavel.Request memory r = _request();
        Gavel.Quote memory q = _quoteFor(r, lenderA, APR);
        q.maxPrincipal = r.principal - 1;

        (bool ok, bytes memory ret) = _tryFill(
            borrower,
            r,
            _signRequest(r, BORROWER_PK),
            q,
            _signQuote(q, LENDER_A_PK),
            _payload(NVDAB_PX, TSLAB_PX, block.timestamp)
        );
        assertFalse(ok);
        assertEq(_sel(ret), Gavel.UnderSize.selector);
    }

    function test_ExpiredQuoteReverts() public {
        Gavel.Request memory r = _request();
        Gavel.Quote memory q = _quoteFor(r, lenderA, APR);
        q.expiry = r.quoteDeadline - 1;

        bytes memory bSig = _signRequest(r, BORROWER_PK);
        bytes memory lSig = _signQuote(q, LENDER_A_PK);
        vm.warp(q.expiry + 1);

        (bool ok, bytes memory ret) =
            _tryFill(borrower, r, bSig, q, lSig, _payload(NVDAB_PX, TSLAB_PX, block.timestamp));
        assertFalse(ok);
        assertEq(_sel(ret), Gavel.QuoteExpired.selector);
    }

    function test_TamperedBasketReverts() public {
        Gavel.Request memory r = _request();
        Gavel.Quote memory q = _quoteFor(r, lenderA, APR);
        bytes memory bSig = _signRequest(r, BORROWER_PK);
        bytes memory lSig = _signQuote(q, LENDER_A_PK);

        r.amounts[0] = r.amounts[0] - 1;

        (bool ok,) = _tryFill(borrower, r, bSig, q, lSig, _payload(NVDAB_PX, TSLAB_PX, block.timestamp));
        assertFalse(ok);
    }

    function test_WrongLenderSignatureReverts() public {
        Gavel.Request memory r = _request();
        Gavel.Quote memory q = _quoteFor(r, lenderA, APR);

        (bool ok,) = _tryFill(
            borrower,
            r,
            _signRequest(r, BORROWER_PK),
            q,
            _signQuote(q, LENDER_B_PK),
            _payload(NVDAB_PX, TSLAB_PX, block.timestamp)
        );
        assertFalse(ok);
    }

    function test_QuoteBoundToRequest() public {
        Gavel.Request memory r1 = _request();
        Gavel.Request memory r2 = _request();
        r2.nonce = 2;

        Gavel.Quote memory q = _quoteFor(r2, lenderA, APR);

        (bool ok, bytes memory ret) = _tryFill(
            borrower,
            r1,
            _signRequest(r1, BORROWER_PK),
            q,
            _signQuote(q, LENDER_A_PK),
            _payload(NVDAB_PX, TSLAB_PX, block.timestamp)
        );
        assertFalse(ok);
        assertEq(_sel(ret), Gavel.BadSignature.selector);
    }

    function test_RequestCannotBeFilledTwice() public {
        Gavel.Request memory r = _request();
        Gavel.Quote memory q = _quoteFor(r, lenderA, APR);
        bytes memory bSig = _signRequest(r, BORROWER_PK);
        bytes memory lSig = _signQuote(q, LENDER_A_PK);
        bytes memory payload = _payload(NVDAB_PX, TSLAB_PX, block.timestamp);

        (bool ok,) = _tryFill(borrower, r, bSig, q, lSig, payload);
        assertTrue(ok);

        (bool ok2, bytes memory ret) = _tryFill(borrower, r, bSig, q, lSig, payload);
        assertFalse(ok2);
        assertEq(_sel(ret), Gavel.AlreadyUsed.selector);
    }

    function test_CancelledRequestCannotBeFilled() public {
        Gavel.Request memory r = _request();
        Gavel.Quote memory q = _quoteFor(r, lenderA, APR);
        bytes memory bSig = _signRequest(r, BORROWER_PK);
        bytes memory lSig = _signQuote(q, LENDER_A_PK);

        vm.prank(borrower);
        gavel.cancelRequest(r, bSig);

        (bool ok, bytes memory ret) =
            _tryFill(borrower, r, bSig, q, lSig, _payload(NVDAB_PX, TSLAB_PX, block.timestamp));
        assertFalse(ok);
        assertEq(_sel(ret), Gavel.AlreadyUsed.selector);
    }

    function test_OnlyBorrowerCancels() public {
        Gavel.Request memory r = _request();
        bytes memory bSig = _signRequest(r, BORROWER_PK);

        vm.prank(lenderA);
        vm.expectRevert(Gavel.NotBorrower.selector);
        gavel.cancelRequest(r, bSig);
    }

    function test_BasketOrderChangesTheHash() public {
        Gavel.Request memory a = _request();
        Gavel.Request memory b = _request();
        (b.tokens[0], b.tokens[1]) = (b.tokens[1], b.tokens[0]);
        (b.amounts[0], b.amounts[1]) = (b.amounts[1], b.amounts[0]);

        assertTrue(gavel.hashRequest(a) != gavel.hashRequest(b));
    }

    // ------------------------------------------------------------- lifecycle

    function test_RepayAtMaturity() public {
        uint256 id = _funded();
        (,, uint96 principal,,, uint64 start, uint64 maturity,,,) = gavel.loanOf(id);

        uint256 expectedInterest = _interest(principal, APR, maturity - start);
        uint256 lenderBefore = usdt.balanceOf(lenderA);

        vm.warp(maturity);
        vm.prank(borrower);
        uint256 paid = gavel.repay(id);

        assertEq(paid, expectedInterest);
        assertEq(usdt.balanceOf(lenderA), lenderBefore + principal + expectedInterest);

        gavel.claimCollateral(id);
        assertEq(nvdab.balanceOf(borrower), NVDAB_QTY);
        assertEq(tslab.balanceOf(borrower), TSLAB_QTY);
    }

    function test_RepayBeforeMaturityReverts() public {
        uint256 id = _funded();
        vm.expectRevert(Gavel.NotMatured.selector);
        vm.prank(borrower);
        gavel.repay(id);
    }

    function test_CloseEarlyChargesBreakFee() public {
        uint256 id = _funded();
        (,, uint96 principal,,, uint64 start, uint64 maturity,,,) = gavel.loanOf(id);

        vm.warp(start + 11 days);

        (uint256 accrued, uint256 payoffNow, uint256 payoffAtMaturity) = gavel.payoffPreview(id);
        uint256 full = _interest(principal, APR, maturity - start);
        uint256 expectedAccrued = _interest(principal, APR, 11 days);
        uint256 expectedFee = ((full - expectedAccrued) * 2_500) / 10_000;

        assertEq(accrued, expectedAccrued);
        assertEq(payoffAtMaturity, principal + full);
        assertEq(payoffNow, principal + expectedAccrued + expectedFee);

        uint256 lenderBefore = usdt.balanceOf(lenderA);
        vm.prank(borrower);
        uint256 paid = gavel.closeEarly(id);

        assertEq(paid, payoffNow);
        assertEq(usdt.balanceOf(lenderA), lenderBefore + paid);
        assertLt(paid, payoffAtMaturity);
    }

    function test_CloseEarlyAfterMaturityReverts() public {
        uint256 id = _funded();
        (,,,,,, uint64 maturity,,,) = gavel.loanOf(id);

        vm.warp(maturity);
        vm.expectRevert(Gavel.Matured.selector);
        vm.prank(borrower);
        gavel.closeEarly(id);
    }

    function test_DefaultAssignsCollateralToLender() public {
        uint256 id = _funded();
        (, address lender,,,,, uint64 maturity,,,) = gavel.loanOf(id);

        vm.warp(uint256(maturity) + 1);
        gavel.markDefault(id);

        vm.prank(borrower);
        gavel.claimCollateral(id);

        assertEq(nvdab.balanceOf(lender), NVDAB_QTY);
        assertEq(tslab.balanceOf(lender), TSLAB_QTY);
    }

    function test_DefaultBeforeGraceReverts() public {
        gavel = new Gavel(IERC20(address(usdt)), 1 days, oracleSigner, 6_500, 8_000, 800);
        gavel.setFeed(address(nvdab), NVDAB_FEED);
        gavel.setFeed(address(tslab), TSLAB_FEED);

        vm.startPrank(borrower);
        nvdab.approve(address(gavel), type(uint256).max);
        tslab.approve(address(gavel), type(uint256).max);
        usdt.approve(address(gavel), type(uint256).max);
        vm.stopPrank();
        vm.prank(lenderA);
        usdt.approve(address(gavel), type(uint256).max);

        uint256 id = _funded();
        (,,,,,, uint64 maturity,,,) = gavel.loanOf(id);

        vm.warp(maturity);
        vm.expectRevert(Gavel.GraceNotElapsed.selector);
        gavel.markDefault(id);
    }

    function test_CannotClaimTwice() public {
        uint256 id = _funded();
        (,,,,,, uint64 maturity,,,) = gavel.loanOf(id);
        vm.warp(maturity);
        vm.prank(borrower);
        gavel.repay(id);

        gavel.claimCollateral(id);
        vm.expectRevert(Gavel.NothingToClaim.selector);
        gavel.claimCollateral(id);
    }

    function test_PausedTokenDelaysButDoesNotTrapClaim() public {
        uint256 id = _funded();
        (,,,,,, uint64 maturity,,,) = gavel.loanOf(id);
        vm.warp(maturity);
        vm.prank(borrower);
        gavel.repay(id);

        nvdab.setPaused(true);
        // The paused asset is skipped; the rest of the basket is still claimable independently.
        gavel.claimCollateral(id);
        assertEq(tslab.balanceOf(borrower), TSLAB_QTY);
        assertEq(nvdab.balanceOf(borrower), 0);

        vm.expectRevert(abi.encodeWithSelector(Gavel.TransferFailed.selector, address(nvdab)));
        gavel.claimCollateralAsset(id, 0);

        nvdab.setPaused(false);
        gavel.claimCollateralAsset(id, 0);
        assertEq(nvdab.balanceOf(borrower), NVDAB_QTY);
    }

    function test_MultiplierChangeDoesNotMoveRawCollateral() public {
        uint256 id = _funded();
        (,,,,,, uint64 maturity,,,) = gavel.loanOf(id);

        nvdab.setUIMultiplier(1.02e18);
        assertEq(nvdab.balanceOfUI(address(gavel)), (NVDAB_QTY * 1.02e18) / 1e18);

        vm.warp(maturity);
        vm.prank(borrower);
        gavel.repay(id);
        gavel.claimCollateral(id);

        assertEq(nvdab.balanceOf(borrower), NVDAB_QTY);
    }

    // ---------------------------------------------------------- liquidation

    function test_CannotLiquidateHealthyLoan() public {
        uint256 id = _funded();
        (bool ok, bytes memory ret) = _tryLiquidate(keeper, id, _payload(NVDAB_PX, TSLAB_PX, block.timestamp));
        assertFalse(ok);
        assertEq(_sel(ret), Gavel.NotLiquidatable.selector);
    }

    function test_LiquidationRequiresOraclePayload() public {
        uint256 id = _funded();
        (bool ok, bytes memory ret) = _tryLiquidate(keeper, id, "");
        assertFalse(ok);
        assertEq(_sel(ret), bytes4(keccak256("InsufficientMetadata()")));
    }

    function test_LiquidationRestoresLtv() public {
        uint256 id = _funded();
        (
            address b_,
            address lender,
            uint96 p_,
            uint16 a_,
            uint16 t_,
            uint64 s_,
            uint64 m_,
            Gavel.Status st_,
            bool c_,
            uint256 acc_
        ) = gavel.loanOf(id);
        uint256 lenderBefore = usdt.balanceOf(lender);

        // basket drops to ~$701k against $600k debt -> 85.6% LTV, above the 80% maintenance line
        (bool ok, bytes memory ret) = _tryLiquidate(keeper, id, _payload(190e18, 350e18, block.timestamp));
        assertTrue(ok);
        (uint256 repaid, uint256 seized) = abi.decode(ret, (uint256, uint256));
        assertGt(repaid, 0);
        assertGt(seized, 0);
        assertEq(usdt.balanceOf(lender), lenderBefore + repaid);

        (,, uint96 principal,,,,, Gavel.Status status,, uint256 accrued) = gavel.loanOf(id);
        assertEq(uint8(status), uint8(Gavel.Status.Funded), "partial liquidation keeps the loan alive");
        assertLt(principal, PRINCIPAL);

        Gavel.Asset[] memory assets = gavel.collateralOf(id);
        uint256 value = (assets[0].amount * 190e18 + assets[1].amount * 350e18) / 1e18;
        uint256 debt = uint256(principal) + accrued;

        // restored to the initial LTV, within rounding (debt is 6-dec, value is 18-dec)
        assertLe(debt * 1e12 * 10_000, (6_500 * value * 10_001) / 10_000);
        // the keeper kept the bonus: seized value ~= repaid * 1.08
        Gavel.Asset[] memory before = new Gavel.Asset[](2);
        before[0].amount = NVDAB_QTY - assets[0].amount;
        before[1].amount = TSLAB_QTY - assets[1].amount;
        uint256 seizedValue = (before[0].amount * 190e18 + before[1].amount * 350e18) / 1e18;
        assertGe(seizedValue + 1e18, (repaid * 1e12 * 10_800) / 10_000);
    }

    function test_FullLiquidationClosesLoan() public {
        uint256 id = _funded();
        (
            address b_,
            address lender,
            uint96 p_,
            uint16 a_,
            uint16 t_,
            uint64 s_,
            uint64 m_,
            Gavel.Status st_,
            bool c_,
            uint256 acc_
        ) = gavel.loanOf(id);
        uint256 lenderBefore = usdt.balanceOf(lender);
        uint256 debtBefore = gavel.debtOf(id);

        // value ~$611k, inside the keeper bonus of the $600k debt -> repayment capped at debt
        (bool ok, bytes memory ret) = _tryLiquidate(keeper, id, _payload(170e18, 290e18, block.timestamp));
        assertTrue(ok);
        (uint256 repaid,) = abi.decode(ret, (uint256, uint256));
        assertEq(repaid, debtBefore);
        assertEq(usdt.balanceOf(lender), lenderBefore + repaid);

        (,,,,,,, Gavel.Status status, bool claimed,) = gavel.loanOf(id);
        assertEq(uint8(status), uint8(Gavel.Status.Liquidated));
        assertTrue(claimed);

        Gavel.Asset[] memory assets = gavel.collateralOf(id);
        assertEq(assets[0].amount, 0);
        assertEq(assets[1].amount, 0);

        vm.expectRevert(Gavel.NothingToClaim.selector);
        gavel.claimCollateral(id);
    }

    // --------------------------------------------------- feed snapshot / epochs

    function test_FeedSnapshotSurvivesOwnerRotation() public {
        uint256 id = _funded();

        // The owner rotates NVDAB to a different feed after the loan is live.
        gavel.setFeed(address(nvdab), bytes4(0x00000003));

        // The old payload only contains the feed snapshotted at fill. If liquidation read feedOf,
        // the consumer would reject the missing feed 3.
        (bool ok,) = _tryLiquidate(keeper, id, _payload(170e18, 290e18, block.timestamp));
        assertTrue(ok, "loan feed should be snapshotted");
    }

    function test_ReverseSplitStalePriceReverts() public {
        uint256 id = _funded();
        uint64 epoch = uint64(block.timestamp + 1);
        gavel.setFeedEpoch(address(nvdab), epoch);
        gavel.setFeedEpoch(address(tslab), epoch);

        // Pre-split price with a timestamp before the corporate action cannot be used.
        (bool ok, bytes memory ret) = _tryLiquidate(keeper, id, _payload(170e18, 290e18, block.timestamp));
        assertFalse(ok);
        assertEq(_sel(ret), Gavel.PriceBeforeEpoch.selector);

        // Once post-split prices exist, the multiplier and price agree again.
        nvdab.setUIMultiplier(0.5e18);
        tslab.setUIMultiplier(0.5e18);
        vm.warp(epoch);
        (ok, ret) = _tryLiquidate(keeper, id, _payload(520e18, 920e18, epoch));
        assertFalse(ok);
        assertEq(_sel(ret), Gavel.NotLiquidatable.selector, "63% LTV is healthy");
    }

    function test_PausedAssetDoesNotFreezeLiquidation() public {
        uint256 id = _funded();
        nvdab.setPaused(true);

        (bool ok, bytes memory ret) = _tryLiquidate(keeper, id, _payload(170e18, 290e18, block.timestamp));
        assertTrue(ok);
        (uint256 repaid,) = abi.decode(ret, (uint256, uint256));
        assertGt(repaid, 0);

        Gavel.Asset[] memory assets = gavel.collateralOf(id);
        assertEq(assets[0].amount, NVDAB_QTY, "paused asset stays in the loan");
        assertLt(assets[1].amount, TSLAB_QTY, "transferable asset was seized");

        (,,,,,,, Gavel.Status status,,) = gavel.loanOf(id);
        assertEq(uint8(status), uint8(Gavel.Status.Funded), "partial recovery keeps the loan alive");
    }

    function test_DebtOfZeroAfterRepayAndClose() public {
        uint256 id = _funded();
        (,,,,,, uint64 maturity,,,) = gavel.loanOf(id);

        vm.warp(maturity);
        vm.prank(borrower);
        gavel.repay(id);
        assertEq(gavel.debtOf(id), 0, "settled loan has no outstanding debt");
        gavel.claimCollateral(id);

        uint256 id2 = _funded();
        vm.prank(borrower);
        gavel.closeEarly(id2);
        assertEq(gavel.debtOf(id2), 0, "closed loan has no outstanding debt");
    }

    function test_LoansOfTracksBorrower() public {
        uint256 id = _funded();
        uint256[] memory ids = gavel.loansOf(borrower);
        assertEq(ids.length, 1);
        assertEq(ids[0], id);
    }

    function testFuzz_RequestHashBindsAmountAndNonce(uint256 amount, uint256 nonce) public {
        amount = bound(amount, 1, 1e30);
        nonce = bound(nonce, 1, type(uint64).max);
        Gavel.Request memory a = _request();
        Gavel.Request memory b = _requestWithNonce(nonce);
        b.amounts[0] = amount;
        if (amount == a.amounts[0] && nonce == a.nonce) return;
        assertTrue(gavel.hashRequest(a) != gavel.hashRequest(b));
    }

    function testFuzz_DebtIsMonotonicAndCapped(uint64 dt) public {
        uint256 id = _funded();
        (,,,,, uint64 start, uint64 maturity,,,) = gavel.loanOf(id);
        dt = uint64(bound(dt, 0, 365 days));
        vm.warp(uint256(start) + dt);

        uint256 debt = gavel.debtOf(id);
        assertGe(debt, PRINCIPAL, "debt below principal");
        uint256 atMaturity = uint256(PRINCIPAL) + _interest(PRINCIPAL, APR, TENOR);
        assertLe(debt, atMaturity, "interest accrued past maturity");
        assertLe(maturity, uint256(start) + 365 days);
    }

    function testFuzz_PayoffPreviewCoversDebt(uint64 dt) public {
        uint256 id = _funded();
        (,,,,, uint64 start, uint64 maturity,,,) = gavel.loanOf(id);
        dt = uint64(bound(dt, 0, TENOR));
        vm.warp(uint256(start) + dt);

        (uint256 accrued, uint256 payoffNow, uint256 payoffAtMaturity) = gavel.payoffPreview(id);
        uint256 debt = gavel.debtOf(id);
        assertEq(accrued, debt - PRINCIPAL);
        assertGe(payoffNow, debt, "payoff must cover debt");
        assertGe(payoffAtMaturity, PRINCIPAL);
        if (uint256(start) + dt >= maturity) assertEq(payoffNow, payoffAtMaturity, "no fee after maturity");
    }

    function test_FeeOnTransferCurrencyReverts() public {
        MockFeeBStock feeCurrency = new MockFeeBStock("Fee USD", "FUSD");
        Gavel feeGavel = new Gavel(IERC20(address(feeCurrency)), 0, oracleSigner, 6_500, 8_000, 800);
        feeGavel.setFeed(address(nvdab), NVDAB_FEED);

        feeCurrency.mint(lenderA, 1_000_000e18);
        vm.prank(lenderA);
        feeCurrency.approve(address(feeGavel), type(uint256).max);
        vm.prank(borrower);
        nvdab.approve(address(feeGavel), type(uint256).max);

        address[] memory tokens = new address[](1);
        uint256[] memory amounts = new uint256[](1);
        tokens[0] = address(nvdab);
        amounts[0] = 100e18;
        Gavel.Request memory r = Gavel.Request({
            borrower: borrower,
            tokens: tokens,
            amounts: amounts,
            principal: 10_000e6,
            tenor: TENOR,
            quoteDeadline: uint64(block.timestamp + 1 hours),
            nonce: 77
        });
        Gavel.Quote memory q = Gavel.Quote({
            lender: lenderA,
            requestHash: feeGavel.hashRequest(r),
            maxPrincipal: r.principal,
            aprBps: APR,
            takeBps: TAKE,
            expiry: uint64(block.timestamp + 1 days)
        });
        (uint8 bv, bytes32 br, bytes32 bs) = vm.sign(BORROWER_PK, feeGavel.digest(feeGavel.hashRequest(r)));
        (uint8 lv, bytes32 lr, bytes32 ls) = vm.sign(LENDER_A_PK, feeGavel.digest(feeGavel.hashQuote(q)));

        bytes memory data = abi.encodePacked(
            abi.encodeCall(Gavel.fill, (r, abi.encodePacked(br, bs, bv), q, abi.encodePacked(lr, ls, lv))),
            _onePayload(NVDAB_FEED, 250e18, block.timestamp)
        );
        vm.prank(borrower);
        (bool ok, bytes memory ret) = address(feeGavel).call(data);
        assertFalse(ok);
        assertEq(_sel(ret), Gavel.UnsupportedToken.selector);
    }

    function test_FeeOnTransferCollateralReverts() public {
        MockFeeBStock feeToken = new MockFeeBStock("Fee Stock", "FEE");
        bytes4 feeFeed = 0x00000003;
        gavel.setFeed(address(feeToken), feeFeed);

        feeToken.mint(borrower, 1_000e18);
        vm.prank(borrower);
        feeToken.approve(address(gavel), type(uint256).max);

        address[] memory tokens = new address[](1);
        uint256[] memory amounts = new uint256[](1);
        tokens[0] = address(feeToken);
        amounts[0] = 1_000e18;
        Gavel.Request memory r = Gavel.Request({
            borrower: borrower,
            tokens: tokens,
            amounts: amounts,
            principal: 100e6,
            tenor: TENOR,
            quoteDeadline: uint64(block.timestamp + 1 hours),
            nonce: 99
        });
        Gavel.Quote memory q = _quoteFor(r, lenderA, APR);

        (bool ok, bytes memory ret) = _tryFill(
            borrower,
            r,
            _signRequest(r, BORROWER_PK),
            q,
            _signQuote(q, LENDER_A_PK),
            _onePayload(feeFeed, 1e18, block.timestamp)
        );
        assertFalse(ok);
        assertEq(_sel(ret), Gavel.UnsupportedToken.selector);
    }
}
