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
/// @dev Every mint and every transfer charges a 66.6666 basis-point fee in
///      LOVER (666_666 / 100_000_000), sent to `feeWallet`. The fee is deducted
///      from the gross amount, so the recipient receives the net. The owner can
///      change `feeWallet`; the rate itself is immutable.
contract LoverRiver is ERC20, Ownable {
    /// @notice Fee numerator: 66.6666 basis points = 666_666 / 100_000_000.
    uint256 public constant FEE_NUMERATOR = 666_666;
    /// @notice Fee denominator (100%).
    uint256 public constant FEE_DENOMINATOR = 100_000_000;

    /// @notice Maximum total supply. 0 means unlimited.
    uint256 public immutable CAP;

    /// @notice Receives every fee. Owner-controlled; defaults to the treasury.
    address public feeWallet;

    /// @notice `amount` is the net LOVER the recipient received, after the fee.
    event RewardPaid(address indexed recipient, uint256 amount);
    /// @notice `amount` is the net LOVER the recipient received, after the fee.
    event OperatorTransfer(address indexed from, address indexed to, uint256 amount);
    event FeeWalletUpdated(address indexed previousWallet, address indexed newWallet);

    constructor(address treasury, uint256 cap) ERC20("loveriver", "LOVER") Ownable(treasury) {
        require(treasury != address(0), "LoverRiver: treasury is the zero address");
        CAP = cap;
        feeWallet = treasury;
        // Mint-on-demand: supply starts at zero.
    }

    function _checkCap(uint256 amount) internal view {
        if (CAP > 0) {
            require(totalSupply() + amount <= CAP, "LoverRiver: cap exceeded");
        }
    }

    /// @notice Fee charged on `amount` at 66.6666 bps, rounded down.
    function feeFor(uint256 amount) public pure returns (uint256) {
        return (amount * FEE_NUMERATOR) / FEE_DENOMINATOR;
    }

    /// @notice Change the fee wallet. Operator only.
    function setFeeWallet(address newWallet) external onlyOwner {
        require(newWallet != address(0), "LoverRiver: fee wallet is the zero address");
        require(newWallet != address(this), "LoverRiver: fee wallet is the token");
        address previous = feeWallet;
        feeWallet = newWallet;
        emit FeeWalletUpdated(previous, newWallet);
    }

    /// @dev Mint `amount` gross and return the net sent to `to`.
    function _mintWithFee(address to, uint256 amount) internal returns (uint256 net) {
        uint256 fee = feeFor(amount);
        if (fee > 0) {
            _mint(feeWallet, fee);
        }
        net = amount - fee;
        _mint(to, net);
    }

    /// @notice Mint `amount` new tokens to `to`, minus the fee. Operator only.
    function mint(address to, uint256 amount) external onlyOwner {
        require(to != address(0), "LoverRiver: mint to the zero address");
        _checkCap(amount);
        _mintWithFee(to, amount);
    }

    /// @notice Pay a reward: mint `amount` gross, send the net to `recipient`.
    ///         Operator only.
    function payReward(address recipient, uint256 amount) external onlyOwner {
        require(recipient != address(0), "LoverRiver: reward to the zero address");
        _checkCap(amount);
        uint256 net = _mintWithFee(recipient, amount);
        emit RewardPaid(recipient, net);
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
            uint256 net = _mintWithFee(recipients[i], amounts[i]);
            emit RewardPaid(recipients[i], net);
        }
    }

    /// @notice Move `amount` tokens from `from` to `to` without allowance,
    ///         minus the fee. Operator only.
    function operatorTransfer(address from, address to, uint256 amount) external onlyOwner {
        require(from != address(0) && to != address(0), "LoverRiver: zero address");
        _transfer(from, to, amount);
        emit OperatorTransfer(from, to, amount - feeFor(amount));
    }

    /// @notice Send `amounts[i]` tokens from msg.sender to `recipients[i]` in one
    ///         transaction, minus the fee.
    function batchTransfer(address[] calldata recipients, uint256[] calldata amounts) external returns (bool) {
        require(recipients.length == amounts.length, "LoverRiver: length mismatch");
        require(recipients.length <= 500, "LoverRiver: too many recipients");
        for (uint256 i = 0; i < recipients.length; ++i) {
            require(recipients[i] != address(0), "LoverRiver: zero address");
            _transfer(msg.sender, recipients[i], amounts[i]);
        }
        return true;
    }

    /// @dev Take the fee from every transfer (not mint/burn), then move the net.
    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = feeFor(value);
            if (fee > 0) {
                super._update(from, feeWallet, fee);
                value -= fee;
            }
        }
        super._update(from, to, value);
    }
}
