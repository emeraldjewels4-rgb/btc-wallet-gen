// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/// @title loveriver (LOVER) - mint-on-demand BEP-20 token for BNB Smart Chain.
/// @notice There is no fixed supply: the operator (owner) mints new LOVER on
///         demand, e.g. to pay rewards. An optional immutable cap (0 = no cap)
///         bounds the total supply when one is set at deploy time, so a
///         compromised key cannot mint beyond the declared ceiling. The ERC-20
///         implementation is OpenZeppelin's audited `ERC20` plus `Ownable`.
/// @dev Every mint and every transfer charges a fee in LOVER (66.6666 basis
///      points by default), sent to `feeWallet`. The fee is deducted from the
///      gross amount, so the recipient receives the net. The owner can change
///      `feeWallet` and the fee rate (capped at 10%); the owner can also pause
///      transfers in an emergency.
contract LoverRiver is ERC20, Ownable, Pausable {
    /// @notice Fee numerator: 66.6666 basis points = 666_666 / 100_000_000.
    /// @dev Mutable via `setFeeRate`, but never above `MAX_FEE_NUMERATOR`.
    uint256 public FEE_NUMERATOR = 666_666;
    /// @notice Fee denominator (100%).
    uint256 public constant FEE_DENOMINATOR = 100_000_000;
    /// @notice Hard cap on the fee rate: 10% (10_000_000 / 100_000_000).
    uint256 public constant MAX_FEE_NUMERATOR = 10_000_000;

    /// @notice Maximum total supply. 0 means unlimited.
    uint256 public immutable CAP;

    /// @notice Receives every fee. Owner-controlled; defaults to the treasury.
    address public feeWallet;

    /// @notice Addresses exempt from the transfer fee (fee wallet, treasury,
    ///         and any DEX pool/router the owner exempts). Exempt addresses can
    ///         move tokens without incurring the fee, which keeps liquidity
    ///         pools and treasury operations from being drained by fees.
    mapping(address => bool) public isFeeExempt;

    /// @notice `amount` is the net LOVER the recipient received, after the fee.
    event RewardPaid(address indexed recipient, uint256 amount);
    /// @notice `amount` is the net LOVER the recipient received, after the fee.
    event OperatorTransfer(address indexed from, address indexed to, uint256 amount);
    event FeeWalletUpdated(address indexed previousWallet, address indexed newWallet);
    event FeeExemptionUpdated(address indexed account, bool exempt);
    event FeeRateUpdated(uint256 previousNumerator, uint256 newNumerator);
    event PausedBy(address indexed account);
    event UnpausedBy(address indexed account);

    constructor(address treasury, uint256 cap) ERC20("loveriver", "LOVER") Ownable(treasury) {
        require(treasury != address(0), "LoverRiver: treasury is the zero address");
        CAP = cap;
        feeWallet = treasury;
        // Treasury and fee wallet are fee-exempt by default.
        isFeeExempt[treasury] = true;
        // Mint-on-demand: supply starts at zero.
    }

    function _checkCap(uint256 amount) internal view {
        if (CAP > 0) {
            require(totalSupply() + amount <= CAP, "LoverRiver: cap exceeded");
        }
    }

    /// @notice Fee charged on `amount` at the current rate, rounded down.
    function feeFor(uint256 amount) public view returns (uint256) {
        return (amount * FEE_NUMERATOR) / FEE_DENOMINATOR;
    }

    /// @notice Change the fee wallet. Operator only. The new wallet becomes
    ///         fee-exempt and the previous one keeps its exemption.
    function setFeeWallet(address newWallet) external onlyOwner whenNotPaused {
        require(newWallet != address(0), "LoverRiver: fee wallet is the zero address");
        require(newWallet != address(this), "LoverRiver: fee wallet is the token");
        address previous = feeWallet;
        feeWallet = newWallet;
        isFeeExempt[newWallet] = true;
        emit FeeWalletUpdated(previous, newWallet);
    }

    /// @notice Exempt (or un-exempt) an address from the transfer fee.
    ///         Operator only. Used to whitelist DEX pools/routers and treasury
    ///         counterparties so liquidity is not drained by fees.
    function setFeeExempt(address account, bool exempt) external onlyOwner whenNotPaused {
        require(account != address(0), "LoverRiver: zero address");
        isFeeExempt[account] = exempt;
        emit FeeExemptionUpdated(account, exempt);
    }

    /// @notice Change the fee rate (numerator over FEE_DENOMINATOR). Operator only.
    ///         Capped at MAX_FEE_NUMERATOR (10%) so a compromised key cannot
    ///         raise the fee beyond the declared ceiling.
    function setFeeRate(uint256 newNumerator) external onlyOwner whenNotPaused {
        require(newNumerator <= MAX_FEE_NUMERATOR, "LoverRiver: fee rate above cap");
        uint256 previous = FEE_NUMERATOR;
        FEE_NUMERATOR = newNumerator;
        emit FeeRateUpdated(previous, newNumerator);
    }

    /// @notice Pause all transfers and minting. Operator only.
    function pause() external onlyOwner {
        _pause();
        emit PausedBy(msg.sender);
    }

    /// @notice Resume transfers and minting. Operator only.
    function unpause() external onlyOwner {
        _unpause();
        emit UnpausedBy(msg.sender);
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
    function mint(address to, uint256 amount) external onlyOwner whenNotPaused {
        require(to != address(0), "LoverRiver: mint to the zero address");
        _checkCap(amount);
        _mintWithFee(to, amount);
    }

    /// @notice Pay a reward: mint `amount` gross, send the net to `recipient`.
    ///         Operator only.
    function payReward(address recipient, uint256 amount) external onlyOwner whenNotPaused {
        require(recipient != address(0), "LoverRiver: reward to the zero address");
        _checkCap(amount);
        uint256 net = _mintWithFee(recipient, amount);
        emit RewardPaid(recipient, net);
    }

    /// @notice Pay rewards to many recipients in one transaction. Operator only.
    function batchPayReward(address[] calldata recipients, uint256[] calldata amounts) external onlyOwner whenNotPaused {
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
    function operatorTransfer(address from, address to, uint256 amount) external onlyOwner whenNotPaused {
        require(from != address(0) && to != address(0), "LoverRiver: zero address");
        _transfer(from, to, amount);
        emit OperatorTransfer(from, to, amount - feeFor(amount));
    }

    /// @notice Send `amounts[i]` tokens from msg.sender to `recipients[i]` in one
    ///         transaction, minus the fee.
    function batchTransfer(address[] calldata recipients, uint256[] calldata amounts) external whenNotPaused returns (bool) {
        require(recipients.length == amounts.length, "LoverRiver: length mismatch");
        require(recipients.length <= 500, "LoverRiver: too many recipients");
        for (uint256 i = 0; i < recipients.length; ++i) {
            require(recipients[i] != address(0), "LoverRiver: zero address");
            _transfer(msg.sender, recipients[i], amounts[i]);
        }
        return true;
    }

    /// @dev Take the fee from every transfer (not mint/burn), unless either
    ///      side is fee-exempt, then move the net (or the full amount).
    function _update(address from, address to, uint256 value) internal override {
        require(!paused(), "LoverRiver: paused");
        if (from != address(0) && to != address(0) && !isFeeExempt[from] && !isFeeExempt[to]) {
            uint256 fee = feeFor(value);
            if (fee > 0) {
                super._update(from, feeWallet, fee);
                value -= fee;
            }
        }
        super._update(from, to, value);
    }
}
