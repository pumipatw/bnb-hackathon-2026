// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import { ERC20 } from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/**
 * @notice Mirrors the bStock behaviours that matter to Gavel:
 *         - BEP-677 / EIP-8056 UI multiplier (display only; raw balances never change)
 *         - issuer pause that blocks every transfer
 *         - per-token blocklist
 *         Raw accounting is what the protocol uses; the multiplier is only exposed for valuation.
 */
contract MockBStock is ERC20 {
    uint256 public uiMultiplier = 1e18;
    bool public paused;
    mapping(address => bool) public blocked;

    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) { }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setUIMultiplier(uint256 multiplier) external {
        uiMultiplier = multiplier;
    }

    function setPaused(bool paused_) external {
        paused = paused_;
    }

    function setBlocked(address account, bool blocked_) external {
        blocked[account] = blocked_;
    }

    function balanceOfUI(address account) external view returns (uint256) {
        return (balanceOf(account) * uiMultiplier) / 1e18;
    }

    function _update(address from, address to, uint256 value) internal override {
        require(!paused, "bstock: paused");
        if (from != address(0)) require(!blocked[from], "bstock: blocked from");
        if (to != address(0)) require(!blocked[to], "bstock: blocked to");
        super._update(from, to, value);
    }
}
