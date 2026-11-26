// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import { Script } from "forge-std/Script.sol";
import { console2 } from "forge-std/console2.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { Gavel } from "../src/Gavel.sol";

/**
 * @notice BSC mainnet deployment for the ANTB + NVDAB pilot.
 *
 * Defaults are the same parameters used by the local demo:
 *   grace 86400, max LTV 6500, maintenance LTV 8000, liquidation bonus 800.
 *
 *   BSC_RPC_URL=https://bsc-dataseed.binance.org \
 *   DEPLOYER_ACCOUNT=my-keystore \
 *   forge script script/DeployMainnet.s.sol:DeployMainnet --rpc-url "$BSC_RPC_URL" --broadcast
 *
 * Optional:
 *   OWNER=0x...              transfer ownership after feeds are registered
 *   USDT / ORACLE_SIGNER     override the defaults
 *   MAX_LTV_BPS / MAINTENANCE_LTV_BPS / LIQUIDATION_BONUS_BPS / GRACE
 */
contract DeployMainnet is Script {
    address internal constant DEFAULT_USDT = 0x55d398326f99059fF775485246999027B3197955;
    address internal constant DEFAULT_ORACLE_SIGNER = 0x59eD4701224fD9e2a85Ef2946c2ab828C1dDC600;

    address internal constant ANTB = 0x38Dd26788Cf2d901E3aBf04efE3007d459d0Fc53;
    address internal constant NVDAB = 0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436;
    bytes4 internal constant ANTB_FEED = bytes4(uint32(1169));
    bytes4 internal constant NVDAB_FEED = bytes4(uint32(1005));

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
        require(block.chainid == 56, "not BSC mainnet");
        require(ANTB.code.length > 0, "ANTB has no code on this chain");
        require(NVDAB.code.length > 0, "NVDAB has no code on this chain");

        address usdt = vm.envOr("USDT", DEFAULT_USDT);
        address oracleSigner = vm.envOr("ORACLE_SIGNER", DEFAULT_ORACLE_SIGNER);

        uint256 graceRaw = vm.envOr("GRACE", uint256(1 days));
        uint256 maxLtvRaw = vm.envOr("MAX_LTV_BPS", uint256(6_500));
        uint256 maintenanceRaw = vm.envOr("MAINTENANCE_LTV_BPS", uint256(8_000));
        uint256 bonusRaw = vm.envOr("LIQUIDATION_BONUS_BPS", uint256(800));
        validateConfig(graceRaw, maxLtvRaw, maintenanceRaw, bonusRaw);

        address owner = vm.envOr("OWNER", address(0));

        vm.startBroadcast();
        gavel = new Gavel(
            IERC20(usdt), uint64(graceRaw), oracleSigner, uint16(maxLtvRaw), uint16(maintenanceRaw), uint16(bonusRaw)
        );
        gavel.setFeed(ANTB, ANTB_FEED);
        gavel.setFeed(NVDAB, NVDAB_FEED);
        if (owner != address(0) && owner != gavel.owner()) gavel.transferOwnership(owner);
        vm.stopBroadcast();

        console2.log("GAVEL", address(gavel));
        console2.log("USDT", usdt);
        console2.log("ORACLE_SIGNER", oracleSigner);
        console2.log("ANTB", ANTB);
        console2.log("NVDAB", NVDAB);
        console2.log("MAX_LTV_BPS", maxLtvRaw);
        console2.log("MAINTENANCE_LTV_BPS", maintenanceRaw);
        console2.log("LIQUIDATION_BONUS_BPS", bonusRaw);
        console2.log("GRACE", graceRaw);
        console2.log("OWNER", gavel.owner());
    }
}
