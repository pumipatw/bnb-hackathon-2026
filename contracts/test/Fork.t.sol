// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import { Test } from "forge-std/Test.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import { Gavel } from "../src/Gavel.sol";

interface IBStockLike is IERC20 {
    function uiMultiplier() external view returns (uint256);
    function balanceOfUI(address account) external view returns (uint256);
}

/**
 * @notice Integration smoke test against the real bStock and USDT contracts on BNB Chain.
 *         Runs only when BSC_RPC_URL is set:
 *
 *           BSC_RPC_URL=https://bsc-dataseed.binance.org forge test --match-contract ForkTest -vv
 */
contract ForkTest is Test {
    address internal constant NVDAB = 0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436; // raw 18d
    address internal constant USDT = 0x55d398326f99059fF775485246999027B3197955; // BSC USDT, 18d

    uint256 internal constant BORROWER_PK = 0xB0B;
    uint256 internal constant LENDER_PK = 0xA11CE;
    uint256 internal constant ORACLE_PK = 0x0AC1E;
    bytes4 internal constant NVDAB_FEED = 0x00000001;

    Gavel internal gavel;
    address internal borrower;
    address internal lender;

    uint96 internal constant PRINCIPAL = 10_000e18;
    uint64 internal constant TENOR = 30 days;
    uint256 internal constant QTY = 100e18;

    function setUp() public {
        string memory rpc = vm.envOr("BSC_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc);

        borrower = vm.addr(BORROWER_PK);
        lender = vm.addr(LENDER_PK);

        gavel = new Gavel(IERC20(USDT), 0, vm.addr(ORACLE_PK), 6_500, 8_000, 800);
        gavel.setFeed(NVDAB, NVDAB_FEED);

        deal(NVDAB, borrower, QTY);
        deal(USDT, lender, 1_000_000e18);
        deal(USDT, borrower, 100_000e18);

        vm.startPrank(borrower);
        IBStockLike(NVDAB).approve(address(gavel), type(uint256).max);
        IERC20(USDT).approve(address(gavel), type(uint256).max);
        vm.stopPrank();
        vm.prank(lender);
        IERC20(USDT).approve(address(gavel), type(uint256).max);
    }

    function _request() internal view returns (Gavel.Request memory r) {
        address[] memory tokens = new address[](1);
        uint256[] memory amounts = new uint256[](1);
        tokens[0] = NVDAB;
        amounts[0] = QTY;
        r = Gavel.Request({
            borrower: borrower,
            tokens: tokens,
            amounts: amounts,
            principal: PRINCIPAL,
            tenor: TENOR,
            quoteDeadline: uint64(block.timestamp + 1 hours),
            nonce: 1
        });
    }

    function _payload(uint256 price, uint256 ts) internal view returns (bytes memory) {
        bytes memory packages = abi.encodePacked(NVDAB_FEED, uint80(price), uint48(ts));
        bytes memory signedPart = abi.encodePacked(packages, uint8(1));
        (uint8 v, bytes32 rs, bytes32 s) = vm.sign(ORACLE_PK, keccak256(signedPart));
        return abi.encodePacked(signedPart, rs, s, v, bytes2(0x7096));
    }

    function _fill(Gavel.Request memory r) internal returns (uint256 id) {
        Gavel.Quote memory q = Gavel.Quote({
            lender: lender,
            requestHash: gavel.hashRequest(r),
            maxPrincipal: PRINCIPAL,
            aprBps: 1_380,
            takeBps: 9_200,
            expiry: uint64(block.timestamp + 1 days)
        });

        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(BORROWER_PK, gavel.digest(gavel.hashRequest(r)));
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(LENDER_PK, gavel.digest(gavel.hashQuote(q)));

        bytes memory data = abi.encodePacked(
            abi.encodeCall(Gavel.fill, (r, abi.encodePacked(r1, s1, v1), q, abi.encodePacked(r2, s2, v2))),
            _payload(250e18, block.timestamp)
        );

        vm.prank(borrower);
        (bool ok, bytes memory ret) = address(gavel).call(data);
        require(ok, "fill failed");
        id = abi.decode(ret, (uint256));
    }

    function test_RealBSTockLifecycle() public {
        assertGt(IBStockLike(NVDAB).uiMultiplier(), 0, "multiplier readable");

        Gavel.Request memory r = _request();
        uint256 borrowerUsdt = IERC20(USDT).balanceOf(borrower);

        uint256 id = _fill(r);

        // escrow actually moved real bStocks
        assertEq(IBStockLike(NVDAB).balanceOf(address(gavel)), QTY);
        assertEq(IBStockLike(NVDAB).balanceOf(borrower), 0);
        assertEq(IERC20(USDT).balanceOf(borrower), borrowerUsdt + PRINCIPAL);

        (,,,,,, uint64 maturity,,,) = gavel.loanOf(id);
        vm.warp(maturity);

        vm.prank(borrower);
        gavel.repay(id);

        gavel.claimCollateral(id);
        assertEq(IBStockLike(NVDAB).balanceOf(borrower), QTY);
    }

    function test_RealBSTockDefault() public {
        uint256 id = _fill(_request());

        (,,,,,, uint64 maturity,,,) = gavel.loanOf(id);
        vm.warp(uint256(maturity) + 1);
        gavel.markDefault(id);
        gavel.claimCollateral(id);

        assertEq(IBStockLike(NVDAB).balanceOf(lender), QTY);
    }
}
