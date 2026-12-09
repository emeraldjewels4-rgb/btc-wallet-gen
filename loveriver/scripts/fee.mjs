// Off-chain mirror of the contract's fee: 66.6666 bps in LOVER. The rate is
// immutable on-chain (FEE_NUMERATOR = 666_666, FEE_DENOMINATOR = 100_000_000),
// so these constants are authoritative; deploy verifies them and the audit
// reads them from chain.
// FEE_FLOOR = 1 wei of fee; applied on-chain via max(feeFor(amount), FEE_FLOOR)
export const FEE_NUMERATOR = 666_666n;
export const FEE_DENOMINATOR = 100_000_000n;
export const FEE_FLOOR = 1n;

export function feeFor(amount) {
  if (amount === 0n) return 0n;
  const computed = (amount * FEE_NUMERATOR) / FEE_DENOMINATOR;
  return computed < FEE_FLOOR ? FEE_FLOOR : computed;
}

export function netOf(amount) {
  return amount - feeFor(amount);
}
