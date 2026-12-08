// Off-chain mirror of the contract's fee: 66.6666 bps in LOVER. The rate is
// immutable on-chain (FEE_NUMERATOR = 666_666, FEE_DENOMINATOR = 100_000_000),
// so these constants are authoritative; deploy verifies them and the audit
// reads them from chain.
export const FEE_NUMERATOR = 666_666n;
export const FEE_DENOMINATOR = 100_000_000n;

export function feeFor(amount) {
  return (amount * FEE_NUMERATOR) / FEE_DENOMINATOR;
}

export function netOf(amount) {
  return amount - feeFor(amount);
}
