# Roadmap: LOVER fee contract, tooling, and fiatlord indexer

Status of the follow-up ideas raised after the 66.6666 bps fee rollout. Each
item lists why it is worth doing, an effort estimate, and whether it is
implemented. Items are ordered by value.

## Implemented

- **Fee cap invariant + emergency pause + fee-rate governance (contract)**
  `LoverRiver` now inherits `Pausable`, exposes owner-only `pause()`/`unpause()`,
  and `setFeeRate(uint256)` capped at `MAX_FEE_NUMERATOR` (10%). `FEE_NUMERATOR`
  is now mutable state (default 666_666). Why: gives the owner a bounded, safe
  way to react to bugs or market conditions without a contract migration, while
  preventing a compromised key from raising the fee past 10%. Effort: medium.
- **Fee-wallet rotation event verification (tooling)** `set-fee-wallet.mjs` now
  parses and asserts the `FeeWalletUpdated` event in the receipt. Why: closes
  the gap between "tx succeeded" and "the right event fired". Effort: small.
- **Idempotent event ingestion (indexer)** Already in place via
  `UNIQUE KEY (tx_hash, log_index)` + `INSERT IGNORE`; re-runs are safe.
  Why: retries and reorgs cannot double-count. Effort: done.

## High value, not yet started

- **Fee-on-transfer DEX compatibility (contract)** LOVER charges a fee on every
  transfer, which breaks standard AMM swap math. Add a fee-exemption path for
  the fee wallet/treasury and document/test against a Uniswap-style router before
  any liquidity. Why: prevents a silent liquidity failure. Effort: medium.
- **On-chain reconciliation job (indexer)** Periodically compare cumulative
  `RewardPaid`/`OperatorTransfer` plus fee legs to the DB ledger and alert on
  drift. Why: catches ingestion bugs early. Effort: medium.
- **Fee revenue dashboard (fiatlord)** Aggregate fee legs by epoch into KPIs +
  chart. Why: treasury visibility without raw event queries. Effort: small.
- **Forked-chain dry run for set-fee-wallet (tooling)** Run the script against a
  forked BSC node (like rehearse) before `--live`. Why: catches RPC/nonce
  issues without spending gas. Effort: small.
- **Auto-sweep of fee wallet (tooling)** Periodically move accumulated fees to a
  treasury, with a threshold and dry-run. Why: reduces single-wallet exposure.
  Effort: small.

## Lower value / deferred

- **Timelocked fee-rate changes (contract)** Wrap `setFeeRate` in a
  TimelockController so changes are announced before they take effect. Why:
  stronger governance, but adds an external dependency. Effort: medium.
- **Emergency pause scope review (contract)** Confirm which paths (mint, reward,
  transfer) should be individually pausable vs. globally paused. Effort: small.
- **Fee analytics by epoch (indexer)** Per-block fee revenue series. Effort:
  small.

## Flagged / needs clarification

- **"Load to bitcoin original native blockchain" / upstream-downstream currency
  updates** — Unclear scope. LOVER is a BEP-20 on BSC; Bitcoin is a separate
  chain with different address formats and consensus. Any cross-chain work needs
  a defined bridge and threat model before implementation. Not started.
- **"AI advisor" and "upgrade to improve code automatically"** — No concrete
  spec. Could mean an LLM-assisted review bot over the repo, or automated PR
  suggestions. Needs a defined trigger, scope, and cost budget. Not started.
- **"adgy aaron gaughan"** — Appears to be a name; no action implied. If this
  refers to a contributor or reviewer, clarify the intended change.
}