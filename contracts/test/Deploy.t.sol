// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import { Test } from "forge-std/Test.sol";
import { Deploy } from "../script/Deploy.s.sol";

contract DeployTest is Test {
    Deploy internal deploy;

    function setUp() public {
        deploy = new Deploy();
    }

    function test_ValidConfig() public view {
        deploy.validateConfig(1 days, 6_500, 8_000, 800);
    }

    function test_DocumentedMaxLtvEqualsMaintenanceReverts() public {
        vm.expectRevert(bytes("ltv"));
        deploy.validateConfig(1 days, 8_000, 8_000, 800);
    }

    function test_OversizedValuesAreRejectedBeforeNarrowing() public {
        vm.expectRevert(bytes("max ltv too large"));
        deploy.validateConfig(1 days, uint256(type(uint16).max) + 1, 8_000, 800);

        vm.expectRevert(bytes("grace too large"));
        deploy.validateConfig(uint256(type(uint64).max) + 1, 6_500, 8_000, 800);
    }
}
