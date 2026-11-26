// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import { Test } from "forge-std/Test.sol";
import { PullOracleConsumerStandard } from "pull-oracle-consumer/PullOracleConsumerStandard.sol";

/// @notice Minimal consumer used to verify a real Atlas payload outside the loan flow.
contract AtlasHarness is PullOracleConsumerStandard {
    function read(bytes4 feedId) external view returns (uint256 price, uint256 timestamp) {
        return _getVerifiedFeedData(feedId);
    }

    function _isAuthorizedSigner(address signer) internal view override returns (bool) {
        return signer == 0x59eD4701224fD9e2a85Ef2946c2ab828C1dDC600;
    }
}

/**
 * @notice End-to-end check of a payload actually returned by the Atlas API for NVDAB.
 *         Captured 2026-11-26T09:38:06Z, feed 1005, price $149.94336488523398775.
 *         The signature is static, so only the freshness check needs a clock.
 */
contract AtlasLiveTest is Test {
    bytes4 internal constant NVDAB_FEED = 0x000003ed; // 1005
    uint256 internal constant TS = 1_795_685_886;

    bytes internal constant PAYLOAD =
        hex"000003ed000820e1d7eddb26f0a600006b07fdfe0129b19ae82b31f818816f3787434b412af01736fe59c4f9dd6eeb4718ddb52dc20989c4ccf5a4da0c7fe01dc2a7693c891d34ba9ab8de1b7c482302f068ec73351b7096";

    function _call(AtlasHarness h, bytes memory payload) internal returns (bool ok, bytes memory ret) {
        bytes memory data = abi.encodePacked(abi.encodeCall(AtlasHarness.read, (NVDAB_FEED)), payload);
        (ok, ret) = address(h).call(data);
    }

    function test_LiveAtlasPayloadVerifies() public {
        vm.warp(TS);
        AtlasHarness h = new AtlasHarness();

        (bool ok, bytes memory ret) = _call(h, PAYLOAD);
        assertTrue(ok);

        (uint256 price, uint256 timestamp) = abi.decode(ret, (uint256, uint256));
        assertEq(price, 149_943_364_885_233_987_750);
        assertEq(timestamp, TS);
    }

    function test_TamperedLivePayloadReverts() public {
        vm.warp(TS);
        AtlasHarness h = new AtlasHarness();

        bytes memory payload = PAYLOAD;
        payload[20] = bytes1(uint8(payload[20]) ^ 0x01); // flip a bit in the price package

        (bool ok,) = _call(h, payload);
        assertFalse(ok);
    }

    function test_StaleLivePayloadReverts() public {
        vm.warp(TS + 3_600);
        AtlasHarness h = new AtlasHarness();

        (bool ok,) = _call(h, PAYLOAD);
        assertFalse(ok);
    }
}
