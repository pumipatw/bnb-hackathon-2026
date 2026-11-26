// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import { Script } from "forge-std/Script.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { Gavel } from "../src/Gavel.sol";

/**
 * @notice Deploy Gavel against an existing settlement currency.
 *
 *   USDT=0x55d398326f99059fF775485246999027B3197955 \
 *   ORACLE_SIGNER=0x59eD4701224fD9e2a85Ef2946c2ab828C1dDC600 \
 *   GRACE=86400 MAX_LTV_BPS=6500 MAINTENANCE_LTV_BPS=8000 LIQUIDATION_BONUS_BPS=800 \
 *   forge script script/Deploy.s.sol --rpc-url $BSC_RPC_URL --broadcast
 */
contract Deploy is Script {
    /// @dev Validate in uint256 before any narrowing. Explicit uint16/uint64 casts truncate.
    function validateConfig(uint256 grace, uint256 maxLtv, uint256 maintenance, uint256 bonus) public pure {
        require(grace <= type(uint64).max, "grace too large");
        require(maxLtv <= type(uint16).max, "max ltv too large");
        require(maintenance <= type(uint16).max, "maintenance too large");
        require(bonus <= type(uint16).max, "bonus too large");
        require(maxLtv > 0 && maxLtv < maintenance && maintenance <= 10_000, "ltv");
        require(bonus > 0, "bonus");
        require((10_000 + bonus) * maxLtv < 10_000 * 10_000, "bonus too high");
    }

    function run() external returns (Gavel gavel) {
        address usdt = vm.envAddress("USDT");
        address oracleSigner = vm.envAddress("ORACLE_SIGNER");

        uint256 graceRaw = vm.envOr("GRACE", uint256(1 days));
        uint256 maxLtvRaw = vm.envOr("MAX_LTV_BPS", uint256(6_500));
        uint256 maintenanceRaw = vm.envOr("MAINTENANCE_LTV_BPS", uint256(8_000));
        uint256 bonusRaw = vm.envOr("LIQUIDATION_BONUS_BPS", uint256(800));
        validateConfig(graceRaw, maxLtvRaw, maintenanceRaw, bonusRaw);

        vm.startBroadcast();
        gavel = new Gavel(
            IERC20(usdt), uint64(graceRaw), oracleSigner, uint16(maxLtvRaw), uint16(maintenanceRaw), uint16(bonusRaw)
        );
        vm.stopBroadcast();
    }
}
