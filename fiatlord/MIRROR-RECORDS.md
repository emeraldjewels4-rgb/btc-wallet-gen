# Mirror record schema

`build/mined.json` and `build/multichain.json` are **deployment data, not source**.
They are git-ignored on purpose (see `.gitignore`, a whitelist), so a fresh clone
has neither file and `x10_fuse.py check` reports them missing. That is the
intended state until real records exist.

## The one rule

Every value must be copied from a **verified chain source**: a deployment
receipt, a block explorer, or a mint transaction's logs/events. Do not
hand-write, estimate, or fill in a plausible number. A placeholder is worse than
a missing record, because it makes the mirror look complete when nothing has
been verified.

`check()` enforces that distinction:

- A missing file, an empty section, or a placeholder address (`""`, `0x`, or
  `0x` followed by 40 or more zeros) is reported as a **missing-record fault**.
  A bridge row with a bad address is skipped, so its remaining fields are not
  scored. A mined deployment or solution with a bad address is reported, but its
  other fields are still checked.
- With no solutions recorded, supply is reported as unverifiable, not as
  "0 within cap".

## `build/mined.json`

```json
{
  "deployments": { "<chain>": { ...deployment... } },
  "solutions": [ { ...solution... } ]
}
```

### Deployment fields (one per chain)

| Field | Required | Type | Meaning | Source |
|---|---|---|---|---|
| `address` | yes | `0x` + 40 hex | mined-currency contract on that chain | deployment receipt |
| `tx` | yes (for SQL) | 32-byte hex | deployment transaction | receipt |
| `block` | yes | integer | deployment block | receipt |
| `target` | yes | integer > 0 | genesis proof-of-work target | contract read at deploy |
| `halvingInterval` | yes | integer > 0 | blocks between halvings | contract read |
| `retargetEvery` | yes | integer > 0 | blocks between retargets | contract read |
| `targetSeconds` | no | integer | expected block time | contract read |
| `deployedAt` | no | unix seconds | deployment timestamp | receipt |

`check()` validates the address shape, `target > 0`, `halvingInterval > 0`, and
`retargetEvery > 0` for every entry.

### Solution fields (one per mined block, ordered by `block`)

| Field | Required | Type | Meaning | Source |
|---|---|---|---|---|
| `chain` | yes | key of `deployments` | which deployment this solution belongs to | mining tx |
| `tx` | yes | 32-byte hex | solution transaction | explorer |
| `block` | yes | integer | block number | explorer |
| `miner` | yes | `0x` + 40 hex | reward recipient | tx receipt / logs |
| `nonce` | yes | string integer | submitted nonce | tx input |
| `hash` | yes | 32-byte hex | proof digest | tx / contract event |
| `prevHash` | yes | 32-byte hex | digest of the previous solution on that chain | previous row |
| `reward` | yes | integer > 0 | reward in wei | mint event |
| `gasUsed` | no | integer | gas used | receipt |
| `at` | no | unix seconds | block timestamp | explorer |

`check()` validates: chain known, digest and tx are 32 bytes, miner is an
address, digest and tx are unique, `reward > 0`, `int(hash, 16) <= target`, the
`prevHash` chain per chain, total supply within 21,000,000 tokens, and supply
equalling the sum of recorded rewards.

## `build/multichain.json`

```json
{ "deployments": [ { ...bridge row... } ] }
```

| Field | Required | Type | Meaning | Source |
|---|---|---|---|---|
| `chain` | yes | string | chain key (e.g. `btc`, `doge`, `lover`) | — |
| `chainId` | yes | integer > 0 | EVM chain id where the bridge contract lives | explorer / `eth_chainId` |
| `predicted` | yes | `0x` + **40** hex | bridge contract address | deployment receipt |
| `mintedPerChain` | yes | decimal string, wei scale | tokens minted on that chain (18 decimals) | mint logs (see below) |
| `mints` | yes | array of 32-byte hashes | mint transactions | explorer |
| `contractName` | yes | string | contract name for reporting (`Bitcoin`, `LoverRiver`, …) | — |
| `contract` | no | string | legacy field; `build_feed` currently copies this into the mirror's `contract_name` | — |
| `block` | no | integer | deployment block | receipt |
| `tx` | no | 32-byte hex | deployment transaction | receipt |

Notes:

- `0x` + 64 zeros is **66 characters** and can never be an address; `check()`
  rejects it as a placeholder rather than counting it as a deployment.
- `mintedPerChain` is wei: 21,000,000 tokens is
  `21000000000000000000000000`, not `21000000`.
- `verify_bridge.py` reconciles `mintedPerChain` against these mint events, in
  this order: ERC-20 `Transfer(address,address,uint256)` with `from` = zero,
  ERC-1155 `TransferSingle` and `TransferBatch` with `from` = zero, and
  `Mint(address,uint256)` with an indexed recipient. It accepts one event that
  matches the amount and mint transaction set, or the sum of all of them for a
  bridge that uses more than one standard. The verified output's `mintLogs.event`
  names the event that matched; when none does, the error lists each event's
  on-chain total. Add support here before recording a bridge that mints with any
  other event.
- An empty `mints` array is honest only when that chain genuinely has no mints;
  it is not evidence of a completed record.
- **Known mismatch:** `build_feed()` reads `txHash`, but these rows name the
  deployment transaction `tx`, so a deployed mirror would carry a blank
  `deploy_tx`. Add `txHash` (same value) or fix the builder before importing.
- **Known mismatch:** `build_feed()` maps `contract` into `contract_name`, while
  the real name sits in `contractName`. Correct whichever side is wrong before
  importing.

### Verify every row

`verify_bridge.py` can check the whole file in one run that is read-only
against the chain. Leave out `--chain`; each row supplies its own `predicted`
address and `chainId`.

Set the endpoint for each row. The verifier tries these variables in order:

1. `BRIDGE_RPC_URL_<CHAIN>`: the row's `chain` name, uppercased. Every run of
   characters other than letters and digits becomes `_`, and leading and
   trailing underscores are removed. `doge` becomes `BRIDGE_RPC_URL_DOGE`;
   `base-sepolia` becomes `BRIDGE_RPC_URL_BASE_SEPOLIA`.
2. `BRIDGE_RPC_URL_<CHAINID>`: the row's numeric `chainId`. Chain 37 becomes
   `BRIDGE_RPC_URL_37`.
3. `BRIDGE_RPC_URL`: one shared endpoint for every row that has no specific
   variable.

An endpoint must serve the row's chain: the verifier checks `eth_chainId` and
fails the row on a mismatch. `BRIDGE_RPC_TIMEOUT` sets the timeout for each
request, in seconds.

```bash
mkdir -p build/verified
BRIDGE_RPC_URL_DOGE=https://... \
BRIDGE_RPC_URL_LOVER=https://... \
python3 verify_bridge.py --record build/multichain.json \
    --out build/verified/multichain.json
```

Each `chain` value must be unique; a second row for the same chain fails the
run.

If any row fails, the exit status is 1, the failures are printed on stderr, and
no output file is written; an older file at the `--out` path is not removed. If
every row passes, the output has one verified result per row in a `chains`
array, plus `chainsVerified` and `verifiedAt`. The document is printed on
stdout and, with `--out`, also written to the file. A write failure returns 1
before the document is printed. A row with no endpoint in any of the three
places fails with a message that names its `BRIDGE_RPC_URL_<CHAIN>` variable.

For one row instead of all rows, use `--chain <name>`; `--record` is still
required, and the row is checked against `BRIDGE_ADDRESS` and
`BRIDGE_CHAIN_ID`, using `BRIDGE_RPC_URL` as the endpoint.

## `build/provenance.json` (optional)

Embedded verbatim into the feed when present. Not validated by `check()`.

## Workflow

```bash
python3 x10_fuse.py check   # read-only; must report every record ok
python3 x10_fuse.py feed    # build/mirror/feed.json
python3 x10_fuse.py sql     # if checks pass, write build/mirror/mining_mirror.sql
python3 x10_fuse.py push    # if checks pass, import, then re-read supply and compare
```

`push` refuses to import if any check fails, even with `--dry-run`.
`sql` also refuses to write if any check fails. If all checks pass, it writes
an SQL file you can import by hand. It does not import the file for you.

Before you import, resolve the `txHash` and `contractName` mismatches above.
Those fields can still be blank even when all checks pass.
