// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title loveriver (LOVER) - mint-on-demand BEP-20 token for BNB Smart Chain.
/// @notice There is no fixed supply: the operator (owner) mints new LOVER on
///         demand, e.g. to pay rewards. An optional immutable cap (0 = no cap)
///         bounds the total supply when one is set at deploy time, so a
///         compromised key cannot mint beyond the declared ceiling. The ERC-20
///         implementation is OpenZeppelin's audited `ERC20` plus `Ownable`.
contract LoverRiver is ERC20, Ownable {
    /// @notice Maximum total supply. 0 means unlimited.
    uint256 public immutable CAP;

    event RewardPaid(address indexed recipient, uint256 amount);
    event OperatorTransfer(address indexed from, address indexed to, uint256 amount);

    constructor(address treasury, uint256 cap) ERC20("loveriver", "LOVER") Ownable(treasury) {
        require(treasury != address(0), "LoverRiver: treasury is the zero address");
        CAP = cap;
        // Mint-on-demand: supply starts at zero.
    }

    function _checkCap(uint256 amount) internal view {
        if (CAP > 0) {
            require(totalSupply() + amount <= CAP, "LoverRiver: cap exceeded");
        }
    }

    /// @notice Mint `amount` new tokens to `to`. Operator only.
    function mint(address to, uint256 amount) external onlyOwner {
        require(to != address(0), "LoverRiver: mint to the zero address");
        _checkCap(amount);
        _mint(to, amount);
    }

    /// @notice Pay a reward: mint `amount` new tokens to `recipient`. Operator only.
    function payReward(address recipient, uint256 amount) external onlyOwner {
        require(recipient != address(0), "LoverRiver: reward to the zero address");
        _checkCap(amount);
        _mint(recipient, amount);
        emit RewardPaid(recipient, amount);
    }

    /// @notice Pay rewards to many recipients in one transaction. Operator only.
    function batchPayReward(address[] calldata recipients, uint256[] calldata amounts) external onlyOwner {
        require(recipients.length == amounts.length, "LoverRiver: length mismatch");
        require(recipients.length <= 500, "LoverRiver: too many recipients");
        uint256 total = 0;
        for (uint256 i = 0; i < amounts.length; ++i) {
            total += amounts[i];
        }
        _checkCap(total);
        for (uint256 i = 0; i < recipients.length; ++i) {
            require(recipients[i] != address(0), "LoverRiver: zero address");
            _mint(recipients[i], amounts[i]);
            emit RewardPaid(recipients[i], amounts[i]);
        }
    }

    /// @notice Move `amount` tokens from `from` to `to` without allowance. Operator only.
    function operatorTransfer(address from, address to, uint256 amount) external onlyOwner {
        require(from != address(0) && to != address(0), "LoverRiver: zero address");
        _transfer(from, to, amount);
        emit OperatorTransfer(from, to, amount);
    }

    /// @notice Send `amounts[i]` tokens from msg.sender to `recipients[i]` in one transaction.
    function batchTransfer(address[] calldata recipients, uint256[] calldata amounts) external returns (bool) {
        require(recipients.length == amounts.length, "LoverRiver: length mismatch");
        require(recipients.length <= 500, "LoverRiver: too many recipients");
        for (uint256 i = 0; i < recipients.length; ++i) {
            require(recipients[i] != address(0), "LoverRiver: zero address");
            _transfer(msg.sender, recipients[i], amounts[i]);
        }
        return true;
    }
}
