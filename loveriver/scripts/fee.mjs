// Off-chain mirror of the contract's fee. The contract's FEE_NUMERATOR is now
// mutable (owner can call setFeeRate, capped at 10%), so the on-chain value is
// the source of truth. The constants below are the DEFAULT rate used at deploy
// time; for any post-deploy calculation, fetch the active rate from chain with
// `fetchFeeNumerator` (or pass an explicit numerator to feeFor/netOf).
export const DEFAULT_FEE_NUMERATOR = 666_666n;
export const FEE_NUMERATOR = DEFAULT_FEE_NUMERATOR; // backward-compatible alias
export const FEE_DENOMINATOR = 100_000_000n;

export function feeFor(amount, numerator = FEE_NUMERATOR) {
  return (amount * numerator) / FEE_DENOMINATOR;
}

export function netOf(amount, numerator = FEE_NUMERATOR) {
  return amount - feeFor(amount, numerator);
}

// Read the active fee numerator from a deployed LOVER contract.
export async function fetchFeeNumerator(publicClient, tokenAddress, abi) {
  return BigInt(await publicClient.readContract({
    address: tokenAddress,
    abi,
    functionName: 'FEE_NUMERATOR',
  }));
}
