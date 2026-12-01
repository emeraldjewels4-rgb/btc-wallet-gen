// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title loveriver (LOVER) - fixed-supply BEP-20 token for BNB Smart Chain.
/// @notice The entire supply is minted once, to the treasury passed to the
/// constructor. There is no mint, burn, pause, blacklist or owner function, so
/// nobody can change the supply or freeze a balance after deployment. The
/// ERC-20 implementation is OpenZeppelin's audited `ERC20`.
contract LoverRiver is ERC20 {
    /// @dev 69,999,999,991 tokens with 18 decimals.
    uint256 public constant TOTAL_SUPPLY = 69_999_999_991 * 1e18;

    constructor(address treasury) ERC20("loveriver", "LOVER") {
        require(treasury != address(0), "LoverRiver: treasury is the zero address");
        _mint(treasury, TOTAL_SUPPLY);
    }

    /// @notice Send `amounts[i]` tokens to `recipients[i]` in one transaction.
    /// @dev The treasury calls this directly (msg.sender is the payer), so no
    ///      approval is needed. Each recipient is paid atomically with the rest
    ///      of the batch: if any transfer reverts, the whole batch reverts.
    function batchTransfer(address[] calldata recipients, uint256[] calldata amounts) external returns (bool) {
        require(recipients.length == amounts.length, "LoverRiver: length mismatch");
        for (uint256 i = 0; i < recipients.length; ++i) {
            _transfer(msg.sender, recipients[i], amounts[i]);
        }
        return true;
    }
}
