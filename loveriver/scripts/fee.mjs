// Shared off-chain mirror of the contract's fee: 66.6666 bps in LOVER. The
// contract's FEE_NUMERATOR/FEE_DENOMINATOR are the source of truth; deploy
// verifies them, and the audit reads them from chain.
export const FEE_NUMERATOR = 666_666n;
export const FEE_DENOMINATOR = 100_000_000n;

export function feeFor(amount) {
  return (amount * FEE_NUMERATOR) / FEE_DENOMINATOR;
}

export function netOf(amount) {
  return amount - feeFor(amount);
}
