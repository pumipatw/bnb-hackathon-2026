// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import { Test } from "forge-std/Test.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import { Gavel } from "../src/Gavel.sol";
import { MockERC20 } from "../src/mocks/MockERC20.sol";
import { MockBStock } from "../src/mocks/MockBStock.sol";

/// @notice Invariant: recorded collateral is always fully backed by the contract's token balance.
contract GavelInvariantTest is Test {
    Gavel internal gavel;
    MockERC20 internal usdt;
    MockBStock internal nvdab;

    uint256 internal constant BORROWER_PK = 0xB0B;
    uint256 internal constant LENDER_PK = 0xA11CE;
    uint256 internal constant ORACLE_PK = 0x0AC1E;
    bytes4 internal constant FEED = 0x00000001;

    address internal borrower;
    address internal lender;
    address internal oracleSigner;

    uint96 internal constant PRINCIPAL = 10_000e6;
    uint64 internal constant TENOR = 30 days;
    uint256 internal constant QTY = 100e18;
    uint256 internal nonce;

    function setUp() public {
        borrower = vm.addr(BORROWER_PK);
        lender = vm.addr(LENDER_PK);
        oracleSigner = vm.addr(ORACLE_PK);

        usdt = new MockERC20("Tether", "USDT", 6);
        nvdab = new MockBStock("NVIDIA", "NVDAB");
        gavel = new Gavel(IERC20(address(usdt)), 0, oracleSigner, 6_500, 8_000, 800);
        gavel.setFeed(address(nvdab), FEED);

        vm.prank(borrower);
        nvdab.approve(address(gavel), type(uint256).max);
        vm.prank(lender);
        usdt.approve(address(gavel), type(uint256).max);

        targetContract(address(this));
        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = this.fund.selector;
        targetSelector(FuzzSelector({ addr: address(this), selectors: selectors }));
    }

    /// @dev The invariant runner calls this repeatedly; each call creates a fully funded loan.
    function fund() public {
        nvdab.mint(borrower, QTY);
        usdt.mint(lender, PRINCIPAL);

        address[] memory tokens = new address[](1);
        uint256[] memory amounts = new uint256[](1);
        tokens[0] = address(nvdab);
        amounts[0] = QTY;

        Gavel.Request memory r = Gavel.Request({
            borrower: borrower,
            tokens: tokens,
            amounts: amounts,
            principal: PRINCIPAL,
            tenor: TENOR,
            quoteDeadline: uint64(block.timestamp + 1 hours),
            nonce: ++nonce
        });
        Gavel.Quote memory q = Gavel.Quote({
            lender: lender,
            requestHash: gavel.hashRequest(r),
            maxPrincipal: PRINCIPAL,
            aprBps: 1_380,
            takeBps: 9_200,
            expiry: uint64(block.timestamp + 1 days)
        });

        (uint8 bv, bytes32 br, bytes32 bs) = vm.sign(BORROWER_PK, gavel.digest(gavel.hashRequest(r)));
        (uint8 lv, bytes32 lr, bytes32 ls) = vm.sign(LENDER_PK, gavel.digest(gavel.hashQuote(q)));

        bytes memory data = abi.encodePacked(
            abi.encodeCall(Gavel.fill, (r, abi.encodePacked(br, bs, bv), q, abi.encodePacked(lr, ls, lv))),
            _payload(250e18, block.timestamp)
        );
        vm.prank(borrower);
        (bool ok,) = address(gavel).call(data);
        require(ok, "invariant setup fill failed");
    }

    function invariant_collateralIsBacked() public view {
        uint256 recorded;
        uint256 count = gavel.loanCount();
        for (uint256 id = 1; id <= count; ++id) {
            Gavel.Asset[] memory assets = gavel.collateralOf(id);
            for (uint256 i; i < assets.length; ++i) {
                if (assets[i].token == address(nvdab)) recorded += assets[i].amount;
            }
        }
        assertEq(recorded, nvdab.balanceOf(address(gavel)), "collateral accounting drifted");
    }

    function _payload(uint256 price, uint256 ts) internal view returns (bytes memory) {
        bytes memory packages = abi.encodePacked(FEED, uint80(price), uint48(ts));
        bytes memory signedPart = abi.encodePacked(packages, uint8(1));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ORACLE_PK, keccak256(signedPart));
        return abi.encodePacked(signedPart, r, s, v, bytes2(0x7096));
    }
}
