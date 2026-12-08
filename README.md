# btc-wallet-gen

Generates a new self-custody Bitcoin wallet, or restores an existing one, on the
local machine: a BIP-39 seed phrase and the BIP-84 native SegWit (`bc1q...`)
receive addresses it derives under `m/84'/0'/0'/0/i` (Bitcoin mainnet).

No network calls, no file writes, no telemetry.

## Setup

```sh
npm install
```

Requires Node 24 or newer, on npm's 11.x line; the [toolchain](#toolchain)
section states both and what a Dockerfile should pin. The install also turns on
this repository's git hooks - the commit-time secret scan and the push-time
clean-tree check - as [promised below](#before-a-commit).

Released under the [MIT License](LICENSE).

## Toolchain

`package.json` declares what the project runs on, and `npm run check:toolchain`
holds the machine to it:

- `engines.node: ">=24.0.0"` - the floor CI uses.
- `packageManager: "npm@11.19.1"` - only the major is compared, because the npm
  bundled with a Node release varies by patch and a check that failed on that
  would be noise.
- `npm run check:toolchain` - compares both with the Node and npm actually
  running. It exits `1` when they do not match or the declaration is unusable,
  `2` when package.json or npm cannot be read, and in Actions it annotates a
  mismatch. `npm test` runs it, and CI runs it on Linux and Windows, including
  the exact floor and the current LTS.

npm itself only warns when `engines` is missed, so this check is what turns the
declaration into a gate. A Dockerfile should pin the Node major the declaration
names - `FROM node:24`, not `latest` - and copy the installer before `npm ci`,
because `prepare` runs it:

```dockerfile
FROM node:24-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54
WORKDIR /app
COPY package.json package-lock.json install-hooks.mjs ./
RUN npm ci --omit=dev
COPY . .
# The runtime needs node and its installed modules, not npm's own bundled
# packages, which are the high-severity findings the image scan gates on.
RUN rm -rf /usr/local/lib/node_modules/npm \
            /usr/local/lib/node_modules/corepack \
            /usr/local/bin/npm \
            /usr/local/bin/npx \
            /usr/local/bin/corepack \
            /usr/local/bin/yarn \
            /usr/local/bin/yarnpkg
# Drop privileges for the runtime.
RUN chown -R node:node /app
USER node
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node wallet.mjs --help || exit 1
```

At `npm ci` time only the manifests and the installer have been copied, so
there is no work tree: the installer says it is leaving `core.hooksPath` alone
and exits `0`, and the install completes. The shipped `.dockerignore` keeps
`node_modules`, `.git` and the env, seed and state files this project writes out
of the later `COPY . .`, so neither the host's install nor a seed or key backup
reaches the image.

## Generate a new wallet

```sh
node wallet.mjs                # seed phrase + first receive address
node wallet.mjs --count 5      # first 5 receive addresses
node wallet.mjs --show-key     # also print the WIF private key for address #0
```

The seed phrase is printed to stdout once and never stored. To keep it out of
your scrollback, write it into encrypted storage you control. Redirecting the
plain report gives you a file `--restore` will not accept, so use
`--phrase-only`, which writes the 24 words and nothing else - with `--out`, which
creates the file itself instead of leaving its mode to the shell's umask:

```sh
node wallet.mjs --phrase-only --out /path/to/encrypted-volume/seed.txt
node wallet.mjs --restore --show-key --out /path/to/key.wif < seed.txt
```

That file restores directly with `node wallet.mjs --restore < seed.txt`, or with
`node wallet.mjs --restore --phrase-file seed.txt`, which refuses a phrase file
that group or others can read. `--phrase-only` refuses to run when stdout is a
terminal, because printing the phrase there is what the flag exists to prevent.

`--out` creates the file rather than truncating one, so an existing backup is
never silently replaced (exit `1`), and asks for mode `0600`. On POSIX that is
what you get; on Windows, where the mode is ignored, the tool sets an owner-only
ACL with `icacls` instead - your account, plus SYSTEM and Administrators, who can
take ownership regardless - and reads it back, reporting the principals that
actually ended up on the file. If that cannot be set it says so, and means the
file belongs on an encrypted volume there. Nothing of the secret reaches stdout,
so `--out` is also how you do this at a terminal, where `--phrase-only` otherwise
refuses.

## Restore an existing seed phrase

Derives the addresses an existing BIP-84 wallet uses for the same phrase,
offline. Feed the phrase on **stdin**, not as a command-line argument, where it
would be recorded in shell history and the process list:

```sh
node wallet.mjs --restore < seed.txt
cat seed.txt | node wallet.mjs --restore --count 5
node wallet.mjs --restore        # or paste it at the prompt (input is echoed)
```

`--phrase-file PATH` reads it from a named file instead, and asks the question
`--out` answers on the way out: a file that group or others can read is refused,
with its mode in the message, unless `--allow-loose-permissions` says to read it
anyway. It also asks who can replace it, since a `0600` file in a directory
someone else can write to is only as private as the directory - anyone who can
write there can delete it and put their own in its place, with whatever mode they
like. Both refusals name the mode and how to fix it or how to insist; a sticky
directory such as `/tmp` is fine, because there others cannot unlink a file they
do not own. On Windows the same question is answered from the file's ACL instead
of its mode: any principal other than your account, SYSTEM or Administrators
refuses the file, with the same `--allow-loose-permissions` escape. It only says
the permissions could not be checked when the ACL itself cannot be read, rather
than passing an unexamined file.

```sh
chmod 600 seed.txt
node wallet.mjs --restore --phrase-file seed.txt
```

Delete `seed.txt` afterwards.

### BIP-39 passphrase (optional 25th word)

The 25th word is a second secret, and an environment variable sits in the
process table where anything that can list processes may read it. Hand it over on
the other paths instead:

```sh
node wallet.mjs --restore --passphrase-file ~/passphrase.txt < seed.txt
BIP39_PASSPHRASE_FILE=~/passphrase.txt node wallet.mjs --restore < seed.txt
```

The file holds the word on its first line - the final newline, Unix or Windows,
is not part of it. At a terminal with neither a file nor a variable, `wallet.mjs`
asks for it and does not echo what you type:

```sh
node wallet.mjs --restore
```

`BIP39_PASSPHRASE` still works and is used when nothing else is given, printing a
note that says so. Never write it inline (`BIP39_PASSPHRASE='...' node ...`):
that records it in the process list and in your shell history.

The passphrase is part of the wallet: a wrong or missing passphrase yields a
different, empty set of addresses. Confirm by comparing address `#0` — or the
printed receive-chain xpub (`m/84'/0'/0'/0`) — against your existing wallet, or
let `--expect` do that comparison for you.

### Check a restore against a value recorded earlier

A restore that yields the wrong wallet still looks like a successful restore.
Record the account xpub (or address `#0`) when you create the wallet, then let
the restore compare itself against that value:

```sh
node wallet.mjs --restore --expect xpub6... < seed.txt
node wallet.mjs --restore --expect bc1q... < seed.txt
```

`--expect` takes an account, receive-chain or change-chain xpub
(`xpub`/`tpub`) or a bech32 address, looked for among the addresses `--count`
covers (five by default) on either chain,
needs `--restore`, and exits `3` on a mismatch, showing what the phrase actually
derives beside what you expected. A mistyped phrase that still passes the
checksum, a missing 25th word, or a backup of a different wallet all fail here,
before anything is funded.

### Record the wallet so a backup can be checked later

Retyping an xpub years later is how the check gets skipped. `--fingerprint`
writes the account xpub, the receive-chain xpub and the first five addresses
(`--count N` for a different number) to a small text file that holds no phrase
and no key, so it can be committed beside the backup:

```sh
node wallet.mjs --restore --fingerprint wallet-fingerprint.txt < seed.txt
node wallet.mjs --restore --expect-file wallet-fingerprint.txt < seed.txt
```

The second command derives the wallet again and compares every field the file
carries: exit `0` when they all agree, `3` when any differ (naming the field,
what was expected and what the phrase derived), `1` when the file is missing or
is not a fingerprint. A record trimmed down to the two xpubs still verifies what
it keeps. The file is safe to commit but not private: it ties those addresses
together and reveals their balances to anyone who reads it.

The record pins the change chain too (`change-chain-xpub`), which matters after a
restore: a wallet whose funds have moved to change addresses shows up under
`Change addresses (m/84'/0'/0'/1, never handed out)` in every report, so it does
not look like the wrong wallet. A receive-chain xpub cannot derive its sibling
chain, so `--xpub` with one says the change addresses are out of reach rather
than leaving them out silently; pass the account key to see them.

A successful check leaves its timestamp in `.wallet-verify-state.json` (no secret,
and git-ignored), so `watchdog.mjs` can complain once the drill has not been run
for more than 180 days. `--verify-state PATH` writes it somewhere else, which is
what you want when the check is done on the off-line machine and the watchdog
runs on another.

That timestamp also pins the record's contents, by hash of the bytes that were
compared: edit the record afterwards - add an address, fix a comment - and both
the watchdog and the weekly line say the record has changed since, rather than
reporting a green light for a file nobody checked. Running the drill again pins
the new contents. A record that cannot be read at all is not treated as changed:
keeping it on the off-line machine is a legitimate arrangement, so the hash only
speaks when both sides are present. A verification recorded before the state
pinned anything is not a green light either: the watchdog and the weekly line
both say it predates the pinning and ask for the drill, which is what pins the
record.

A successful drill also appends a `wallet-drill` line to the treasury's audit log
(`--audit`, default `refill-audit.jsonl`), carrying the record hash and the same
timestamp the state file got. The state file is editable by anyone who can reach
it; the log is append-only, so the two readers require the pair to match exactly:
rewrite a timestamp, or claim a drill the log never saw, and the watchdog exits
`3` and the weekly line says the audit log has no entry for it. A drill counts as
evidence about the backup, not as refill activity, so it cannot keep the
dead-man's switch quiet.

Deriving an address is not the same as being able to move from it, and the
difference stays invisible until the day the backup is needed. `--spend-check`
signs a p2wpkh spend of address `#0` with the restored key, verifies that
signature against the script the address itself commits to, and throws the
transaction away: no network, no fee, nothing written. Run it as part of the
drill:

```sh
node wallet.mjs --restore --expect-file wallet-fingerprint.txt --spend-check < seed.txt
```

A key that cannot sign for its own address exits `3` and says not to fund the
wallet - the case a derivation check cannot tell apart from a good backup.

The record states its own derivation - `path` (`m/84'/0'/0'`), `coin` (`0`),
`receive-path` and `change-path` - so it still means something to someone
without this tool. [`RECOVERY.md`](RECOVERY.md) is the runbook for that case:
phrase plus record, restored in a wallet that is not this one, checked against
address `#0`, with the published BIP-84 vector as a self-test.

The record also carries `fingerprint-version`, `path` and `passphrase`, so the
check can say what actually went wrong: a missing 25th word is named as such
instead of being blamed on the phrase, a record made for a different derivation
path says so, and a version this tool does not understand is refused rather than
half-read. Older records without those lines still verify normally.

A `descriptor` line pins the script type as well: the account as one line a
descriptor wallet can import, `wpkh([73c5da0a/84h/0h/0h]xpub…/<0;1>/*)#qf45pmyh`,
where `<0;1>` is the receive and change chain in a single BIP-389 step. It holds
no key, so a wallet that imports it watches those addresses and cannot spend
them; restoring funds still starts from the phrase. A wallet importing the xpub
alone has to guess `p2wpkh`, and guessing `p2sh-p2wpkh` from the same key makes
every address differ, which looks exactly like a bad backup. `--expect-file`
checks the line, checksum included, so an edited descriptor is refused rather
than silently meaning something else. A record written before this line existed
still verifies - re-record it to pin the script type. A record whose descriptor
spells the two chains `0;1` without the brackets is refused with a note saying
so, since no wallet imports that form: re-record it.

## Flags

| Flag | Meaning |
| --- | --- |
| `--restore` | derive from a seed phrase read from stdin instead of generating one |
| `--xpub XPUB` | derive from an account (`m/84'/COIN'/0'`) or receive-chain xpub, using `xpub` (mainnet) or `tpub` (testnet), no secret needed |
| `--count N` | how many addresses to cover, 1-20: printed (default 1), or recorded and searched by `--fingerprint` and `--expect` (default 5) |
| `--show-key` | also print the WIF private key for address #0; refused when stdout is a terminal unless `--allow-tty` is passed |
| `--allow-tty` | print that private key to a terminal anyway |
| `--spend-check` | prove a restored backup can spend, not only derive: sign a spend of address #0 offline and verify the signature against the address's own script; needs `--restore`, exits 3 if the key does not control the address |
| `--phrase-only` | print only the new seed phrase on stdout, so a redirect is a restorable backup; generation only, never with `--show-key`, and refuses to run when stdout is a terminal unless `--out` is given |
| `--out PATH` | write what `--show-key` or `--phrase-only` would print to `PATH`: created rather than truncated, mode `0600` on POSIX and an owner-only ACL on Windows |
| `--phrase-file PATH` | read the seed phrase to restore from `PATH` instead of stdin; refused if group or others can read it, can write the directory holding it, or on Windows are named in its ACL |
| `--allow-loose-permissions` | read such a `--phrase-file` anyway |
| `--expect VALUE` | compare a restore against an xpub or address recorded earlier; needs `--restore`, exits 3 on a mismatch |
| `--fingerprint PATH` | write the account, receive-chain and change-chain xpubs, the account's descriptor, and the first five addresses (or `--count N`) to `PATH` as a public record (`-` for stdout) |
| `--expect-file PATH` | compare a restore against that record; needs `--restore`, exits 3 on a mismatch, and records the timestamp on success |
| `--audit PATH` | append the drill to this audit log as well as the verify state (default `refill-audit.jsonl`); needs `--expect-file` |
| `--verify-state PATH` | where that timestamp goes (default `.wallet-verify-state.json`, git-ignored) |
| `--passphrase-file PATH` | read the BIP-39 passphrase from the first line of `PATH`; at a terminal with no file or variable it is asked for without echo |
| `-h`, `--help` | usage |

Environment: `BIP39_PASSPHRASE` (default empty; `--passphrase-file` and
`BIP39_PASSPHRASE_FILE` are preferred, since a variable is readable by other
processes).

## Verify before you fund it

The derivation is the standard BIP-84 path, so the same seed restores to the
same addresses in Sparrow, Electrum, BlueWallet, Coldcard and other BIP-84
wallets — `--restore` shows exactly what those wallets will show. Test with a
small amount first.

## Watch addresses with an xpub

An xpub is public: it derives every receive address and cannot spend anything.
Use the account xpub (`m/84'/0'/0'`) or the receive-chain xpub (`m/84'/0'/0'/0`)
that `--restore` prints. A testnet key serialises as `tpub`, derives `tb1q...`
addresses from `m/84'/1'/0'`, and is accepted the same way:

```sh
node wallet.mjs --xpub xpub6... --count 5
```

Both depths give the same addresses on either network. Output is marked
watch-only; an extended private key (`xprv` or `tprv`), a malformed key, a key
with the wrong prefix or an unsupported depth is refused before anything is
printed. This is the way to collect addresses for
`treasury-summary.mjs` without handling a seed phrase.

## Refill an address from your own treasury (EVM)

`refill.mjs` tops up a target address from a treasury wallet you control when the
target balance drops below a threshold. It moves only your own money between your
own addresses: it cannot create funds and cannot touch a chain it has no key for.

Dry run by default; `--live` requires both caps:

```sh
cp -n .env.example .env     # -n never overwrites an existing .env; paste the key inside
node --env-file=.env refill.mjs --to 0xYOURTARGET \
  --threshold 0.001 --amount 0.005 \
  --max-per-refill 0.01 --total-budget 0.05
```

Add `--live` to sign and broadcast, `--watch 300` to poll every five minutes,
`--chain 11155111` to rehearse on Sepolia, `--rpc URL` for your own endpoint.
`--chain 31337 --rpc http://127.0.0.1:8545` drives a local Anvil/Hardhat/Ganache
node, which is how the send path is rehearsed without touching real funds.

Rails enforced before anything is signed:

- dry run unless `--live` is passed
- `--live` refuses to start without `--max-per-refill` and `--total-budget`
- refuses when the refill breaks the per-refill cap, or when spend recorded in
  `refill-audit.jsonl` would push the chain past its budget
- keeps a spend anchor beside the log, `<audit>.state.json`, holding the highest
  total seen per chain; a log that shrank (deleted, truncated or replaced) is
  refused with exit 3 instead of being read as zero spent
- refuses when the treasury cannot cover value + worst-case gas
- refuses `--to` equal to the zero address or the treasury itself
- takes a run lock, `<audit>.lock` (by default `refill-audit.jsonl.lock`), so a
  scheduled run and a manual run cannot overlap on the same treasury; the run
  that arrives second exits 4 before it touches the network
- audit lines are appended under a short mutex and fsynced, so two processes
  cannot interleave half of an entry
- the key comes from `TREASURY_PRIVATE_KEY` and is never printed, logged or
  audited; RPC URLs (which often carry API keys) are logged by host only

Exit codes: 0 ok/no action, 1 usage or config error, 2 runtime error, 3 refused
by a safety rule, 4 another run holds the lock.

Limits worth knowing:

- EVM chains only (Ethereum, Optimism, Polygon, Base, Arbitrum, Sepolia). A
  Bitcoin refill needs UTXO selection and PSBT signing, which is a separate build.
- Caps are counted per chain from the local audit log. Deleting that log does
  not reset the budget any more: the anchor beside it refuses the next run
  instead. Keep both, and delete the anchor only when the log was rebuilt on
  purpose.
- Rehearse on Sepolia with a throwaway key before pointing this at mainnet funds.
- `npm run rehearse` starts a local Hardhat chain with fake funds and drives the
  live send path end to end: five signed transactions, cap and budget refusals,
  dry-run, and audit-log assertions.

## Refill a Bitcoin address from your own treasury (UTXO + PSBT)

`btc-refill.mjs` builds, signs and broadcasts a transaction that tops up a target
address when its balance drops below a threshold. It spends only your own
confirmed UTXOs, so it cannot create funds.

```sh
# BTC_TREASURY_WIF holds the compressed WIF of the funding wallet
node --env-file=.env btc-refill.mjs --to bc1q... --amount 0.0005 \
  --threshold 0.001 --max-per-refill 0.0006 --total-budget 0.0012
```

Add `--live` to broadcast, `--network testnet|regtest` to rehearse elsewhere,
`--api URL` for a mempool.space-compatible endpoint, and `--fee-rate SATVB` to pin
the fee (otherwise the half-hour rate is fetched).

Rails enforced before anything is signed:

- dry run unless `--live`; `--live` requires both caps
- refuses on cap or budget breach (budget counted once per txid from the audit log)
- refuses when confirmed UTXOs cannot cover the amount plus fee
- refuses an address for the wrong network, an uncompressed WIF, a WIF from
  another network, and a send to the treasury itself
- every input signature is verified locally, against the treasury's P2WPKH
  script, before the transaction is broadcast
- change below 546 sats is left to miners instead of creating a dust output
- takes the same run lock as the EVM tool, `<audit>.lock`, so the two cannot
  overlap on one audit log; the run that arrives second exits 4
- keeps the same spend anchor beside its log (`<audit>.state.json`), so a
  deleted or truncated log is refused instead of being read as zero spent

Fee is a static P2WPKH model (68 vB/input, 31 vB/output); the plan prints the
fee and approximate size, so check it before going live on mainnet. There is no
RBF or CPFP, and each run handles one target address.

`npm run rehearse:btc` drives the whole path against a fake mempool API on a
regtest-style network: real PSBT signing, an independent signature check by the
fake node, UTXO chaining through change, and cap/budget/insufficiency refusals.

## Send calldata on Sepolia (testnet only)

`sepolia-call.mjs` sends one transaction carrying an arbitrary `0x` payload to a
target on Sepolia (chain 11155111). It refuses every other chain, so it can only
spend testnet funds.

```sh
node --env-file=.env sepolia-call.mjs --to 0xCONTRACT --data 0xdeadbeef \
  --value 0.001 --max-per-refill 0.01 --total-budget 0.05
```

Dry run by default; `--live` requires both caps. Rails enforced before signing:

- RPC must report chain 11155111, otherwise the run is refused (exit 3)
- `--max-per-refill` caps value + worst-case gas for the transaction
- `--total-budget` caps value + recorded fees already spent on Sepolia, read from
  `sepolia-call-audit.jsonl` (separate from the refill audit, so the weekly and
  monthly reports never count contract calls as refills)
- calldata must be whole bytes and at most 8192 bytes; the zero address and the
  treasury's own address are refused
- `--data-file PATH` reads the payload from a file instead of the command line,
  for hosts that refuse to spawn a process whose arguments carry a long hex
  string; the same format and size limits apply
- gas is estimated with the payload; if that fails, pass a reviewed `--gas-limit`
- the payload is audited as a keccak256 hash plus byte length, never raw bytes,
  and the confirmed line records the gas fee from the receipt
- takes the same run lock as the other tools (`<audit>.lock`); a second run
  exits 4
- keeps the same spend anchor beside its log, so a deleted or truncated log is
  refused instead of being read as zero spent
- the key comes from `TREASURY_PRIVATE_KEY` and is never printed or audited

`npm run test:sepolia-call` drives it against a local Hardhat node pinned to
chain 11155111: dry run, both caps, the wrong-chain refusal, calldata limits, and
a real signed transaction whose calldata is verified on chain.

## Publish a treasury status page

`status-page.mjs` writes one self-contained HTML file - the only thing in this
project that is meant for a public web host. It reads the refill audit log and,
if you name wallets, their public balances, and publishes a static snapshot:
balances, all-time spend against your budget, refills in the last 24 hours, and
the eight most recent transactions.

```sh
node status-page.mjs --evm 1:0xTREASURY --btc mainnet:bc1q... \
  --budget-eth 0.05 --budget-btc 0.001 --out site/index.html
```

- no keys are read: balances come from public endpoints, the rest from
  `refill-audit.jsonl`
- the page is static - no JavaScript, no external assets, no RPC calls from the
  browser; re-run the script and re-upload to refresh it
- before writing, the HTML is scanned for a private key, WIF, xpub, PEM block or
  Slack webhook URL, and every 32-byte hex value must be a transaction id that is
  already in the audit log; anything else exits 3 and writes nothing
- `site/` is git-ignored, so a snapshot is never committed by accident
- the page carries `noindex, nofollow` so search engines leave it alone

Upload only the generated `site/index.html`. Never upload `.env`, the audit log,
the wallet bundle or `.git`. On x10hosting, open cPanel -> File Manager, enter
`public_html`, and upload `index.html` (or use the FTP account from the panel);
the page is then served at your account's subdomain. Fetch it once in a browser
to confirm it renders before sharing the URL.

`npm run test:status` drives the exporter against a fake RPC, a fake mempool API
and a temp audit log, including the refusal cases.

### Upload it over SFTP

`upload.mjs` sends that one file to the host. Host, username and password come
from `.env.upload` (git-ignored, copied from `.env.upload.example`); nothing is
passed on the command line and the password is never printed.

```sh
cp -n .env.upload.example .env.upload   # -n never overwrites an existing .env.upload; then fill in SFTP_HOST / USER / PASSWORD
node upload.mjs                      # dry run: connects, reports, uploads nothing
node upload.mjs --live               # uploads site/index.html
```

- dry run is the default; it connects, stats the remote directory, and prints
the local size and sha256 plus whether the remote file would be created or
overwritten
- exactly one file is ever transferred, always `site/index.html`, and only if it
looks like the generated page - no `<script>`, valid HTML, at most 1 MiB
- `--remote-dir` must stay relative (no `..`, no absolute paths) and must
already exist; the uploader will not create directories
- a size mismatch after the write is an error, not a silent success
- `--verify URL` fetches the page back over HTTP after a live upload and fails
  unless it answers 200, serves `text/html`, is byte-for-byte the uploaded size,
  and carries the same `<title>`; a stale cached copy is retried once with a
  cache-busting query before it counts as a failure
- `SFTP_PUBLIC_URL` in `.env.upload` sets that URL once, so the weekly publish
  verifies itself without passing a flag
- the password is scrubbed from every message, including connection errors

Exit codes: 0 ok, 1 usage or config error, 2 connection or upload failure,
3 refused.

`npm run test:upload` runs an in-process SFTP server and checks the whole path:
config parsing, dry run writing nothing, a real upload whose bytes match, the
authentication failure, and the path refusals.

### Refresh and re-upload after the weekly roll-up

`publish-status.mjs` regenerates the page and hands it to `upload.mjs`, so the
published snapshot follows the weekly report instead of drifting. `run-weekly.cmd`
calls it with `--live` after the roll-up, so Monday's task also refreshes the page:

- balances come from the public addresses in `summary-wallets.txt`, the same list
  the daily summary uses; with no addresses the page still refreshes with
  activity only
- publishing is opt-in: with no `.env.upload` the page is refreshed locally,
  nothing is uploaded, and the task still exits 0
- a publish failure after a successful roll-up turns the task red, so a broken
  SFTP login is noticed rather than silently serving a stale page
- `node publish-status.mjs` on its own is a dry run: page regenerated locally,
  upload only reports what it would send

`npm run test:publish` checks the orchestration: the refreshed page, the clean
skip without an upload config, the malformed and rejected wallet lines, and an
upload that cannot connect.

### Notice when the scheduled runs stop

Every other guard here reacts to a run that happens and goes wrong. None of them
noticed a run that never happened - a sleeping machine, a disabled task, a
disconnected drive all look exactly like a quiet treasury. `watchdog.mjs` looks
backwards instead: it reads the newest timestamp in the audit log and complains
when nothing has been recorded for about 1.5 times the expected interval.

```sh
node --env-file=.env watchdog.mjs --expected-days 7
```

- `run-weekly.cmd` runs it after the publish step, so a week and a half with no
  refill activity turns the task red and posts to the alert channel - a treasury
  with no ledger, no spend anchor and no backup-drill state has no schedule to
  watch, so a stale verdict is logged but does not fail the task; a drill record
  counts as started, so a lapsed drill still fails
- exit codes: 0 recent activity, 1 usage, 2 runtime, 3 stale - the same code the
  refill tools use for a safety refusal; 4 stays the run lock
- the alert reports the newest entry, its age and the interval, and does not
  invent a cause: the ledger cannot tell "nothing needed doing" from "the
  schedule stopped"
- `--audit` is repeatable, unreadable lines are counted and skipped, and a
  missing log counts as stale rather than as nothing to report
- it also reads the backup timestamp: a successful `--expect-file` run leaves
  `verifiedAt` in `.wallet-verify-state.json`, and a missing timestamp or one
  older than `--wallet-days` (default 180) is stale too - the drill that is done
  once and never repeated is the failure this catches
- nothing is written: this tool only reads the log and that state file, so it is
  safe to run often
- the page carries `<time datetime="...">` with the full ISO instant, so a
  monitor can tell a stale published snapshot from a fresh one without parsing
  prose

A local switch cannot save itself: if the machine is asleep, the weekly task
that runs it is asleep too. Point an external monitor at the published page, or
run `watchdog.mjs` from another host, if you need to hear about a machine that
never wakes.

`npm run test:watchdog` covers the threshold on both sides, the missing log, the
damaged log, several logs at once, the alert with and without a webhook, and the
backup timestamp: fresh, months old, never written and unreadable.

## Slack alerts

Both refill tools post to a Slack incoming webhook when a safety rule refuses a
refill, or when the treasury falls below a floor you set. Create the webhook in
Slack (Apps -> Incoming Webhooks) and put it in `.env`:

```sh
SLACK_WEBHOOK_URL=https://hooks.slack.com/services/...
MIN_TREASURY_ETH=0.01       # optional floor for refill.mjs
MIN_TREASURY_BTC=0.0005     # optional floor for btc-refill.mjs
ALERT_COOLDOWN_SECONDS=900  # identical alerts dedupe for this long
```

Per-run equivalents: `--min-treasury` and `--alert-cooldown`.

- No webhook set means alerts are disabled and the tools behave exactly as before.
- Alert text carries the chain, reason, target, treasury address and mode, and
  never a key, WIF, or RPC URL. The webhook URL is treated as a secret too.
- A refusal names the rule that fired - per-refill cap, total spend budget or
  treasury balance - and states its numbers: the limit, what was already spent,
  what this refill asked for, and the amount over the limit (or short of the
  treasury balance). The same line is written to the run log. Example:

    ```
    :rotating_light: *refill refused (high)* - Ethereum (1)
    budget on Ethereum is spent - sent 0.02 ETH of 0.02 ETH, this refill needs 0.005 ETH
    limit 0.02 ETH | spent 0.02 ETH | remaining 0 ETH | requested 0.005 ETH | over by 0.005 ETH
    target 0xTARGET | treasury 0xTREASURY
    mode LIVE | severity high | rule budget (total spend budget)
    ```
- A failing or slow webhook is logged and ignored, so alerting can never block or
  fail a refill.
- Repeated identical alerts are suppressed for the cooldown window, which keeps a
  `--watch` loop from spamming the channel.

### Routing alerts to separate channels

A Slack incoming webhook belongs to one channel, so sending severities to
different channels means different webhook URLs:

| Alert | Severity | Env var |
| --- | --- | --- |
| Safety-rule refusal | high, `:rotating_light:` | `SLACK_ALERT_WEBHOOK_URL` |
| Treasury below floor | medium, `:warning:` | `SLACK_WARNING_WEBHOOK_URL` |
| Refill sent, daily summary | info, `:white_check_mark:` / `:bank:` | `SLACK_WEBHOOK_URL` |

Routing follows the alert key (`refused:*` and `stale:*` to the alert channel,
`low:*` to the warning channel, everything else to the default), so no call site
can bypass it. `stale:*` is the dead-man's switch below.
An unset dedicated URL falls back to `SLACK_WEBHOOK_URL`; with none of the three
set, alerting is disabled.
Each URL can also come from a file: set `SLACK_WEBHOOK_FILE`,
`SLACK_ALERT_WEBHOOK_FILE` or `SLACK_WARNING_WEBHOOK_FILE` to a path holding just
the URL, and the tool reads it at run time (a `*_FILE` value wins over the
inline URL), so the secret can live outside the project. An unreadable or empty
file fails before anything is sent, and the error names the path, never the URL. Start-up logs the resolved routing using channel names
only, never URLs. Refusal and low-treasury messages also carry an explicit
`severity high` / `severity medium` line, so filters and searches still work if
you keep everything in one channel.

Successful refills also post a short `:white_check_mark:` message with the tx hash,
so the channel shows activity as well as problems.

### Daily treasury summary

`treasury-summary.mjs` prints, and with `--post` sends, a read-only daily summary:
balances for the wallets you list plus refills recorded in the audit log over the
last 24 hours. It needs no private key and signs nothing.

```sh
node --env-file=.env treasury-summary.mjs \
  --evm 1:0xTREASURY --evm 8453:0xTREASURY --btc mainnet:bc1q... --post
```

Schedule it once a day (cron `15 8 * * *`, or Windows Task Scheduler). `--state`
records the last posted date, so a second run the same day is skipped unless
`--force` is passed; a failed post leaves the state untouched so the next run
retries. With no webhook configured it logs a skip once per day and exits 0, and
an empty `summary-wallets.txt` is a once-per-day skip at the wrapper level. On Windows the registered task fires three times a day (08:15, 11:15,
14:15) for exactly that reason: the morning run is the real one and the later
triggers are retries that do nothing once the day's post has succeeded.
`--evm-rpc` / `--btc-api` point it at your own endpoints.

On Windows, `run-summary.cmd` is the scheduler entry point: it reads public
addresses from `summary-wallets.txt` (one `--evm CHAIN:ADDRESS` or
`--btc NETWORK:ADDRESS` pair per line, `#` comments allowed), runs the summary
with `--post`, appends output to
`treasury-summary.log`, and returns node's exit code. Register or refresh it with:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\register-summary.ps1
```

That creates one task with three daily triggers (08:15, 11:15, 14:15) and
`StartWhenAvailable`, so a failed or missed morning post is retried a few hours
later instead of skipping the day. Both config files are git-ignored, andthe task runs only while you are logged on.

### Weekly roll-up

`treasury-weekly.mjs` totals the refills in one ISO calendar week (Monday to
Sunday, UTC) and compares them with the week before, per chain and network:
refill count, spend, recorded fees, daily average, the largest single refill and
the change against the previous week. It reads
only `refill-audit.jsonl`, so it needs no key, RPC or wallet list and still works
when a chain is unreachable.

```sh
node --env-file=.env treasury-weekly.mjs --post
```

`--week YYYY-Www` picks the ISO week (Monday to Sunday, UTC); with no `--week`
it reports the previous week by local date, so the window is the same whichever
day the run happens. `--audit PATH` points at another log, and `--state` records
the posted week so a retry for the same week skips unless `--force` is passed; a
failed post leaves it untouched so the next run retries. With no webhook
configured it logs a skip once per ISO week and exits 0.

Each message ends with a *Backup check* line - when the wallet was last verified
against its fingerprint, and how many days ago - read from the same
`.wallet-verify-state.json` the watchdog uses (`--wallet-state PATH` for another
location). The point is to see the number climbing: the watchdog only speaks up
at 180 days, which is the wrong moment to learn the age for the first time.

On Windows, `run-weekly.cmd` posts it and logs to `treasury-weekly.log`;
`register-weekly.ps1` registers the Monday task with three triggers (08:30,
12:30, 15:30). The morning run is the real one; the lunchtime and afternoon runs
only act if it failed, because `--state` still records the posted window:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\register-weekly.ps1
```

### Monthly roll-up

`treasury-monthly.mjs` summarises one calendar month per chain and network:
refill count, total spend, recorded fees, average refill size and the largest
single refill with its transaction reference, plus a year-to-date block with
cumulative refills, spend and recorded fees per chain since 1 January. Like the
weekly roll-up it reads only the audit log, so it needs no key, RPC or wallet
list. `--webhook-file PATH` posts through a webhook stored in that file, which
wins over `.env` and needs no environment change. The wrapper takes the same path
as its first argument (`run-monthly.cmd C:\path\webhook.txt`), and
`register-monthly.ps1 -WebhookFile C:\path\webhook.txt` passes it to the task.
The weekly and daily wrappers accept the same optional argument. With `--post`
and no webhook configured at all, the monthly run logs that skip once per month
and exits 0, so a scheduled run does not report a failure and the retries stay
quiet; a configured but unreadable file is still an error (exit 2).

```sh
node --env-file=.env treasury-monthly.mjs --post
```

`--month YYYY-MM` picks the calendar month (whole month, UTC). With no
`--month`, it reports the previous month by local date, which is what the
1st-of-month task should post. `--state` records the posted month so a retry for
the same month skips unless `--force` is passed, and a failed post leaves it
untouched so the next run retries.

On Windows, `run-monthly.cmd` posts it and logs to `treasury-monthly.log`;
`register-monthly.ps1` registers the 1st-of-month task with 09:00, 13:00 and
16:00 triggers (the later two are retries that exit immediately once the window
has posted):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\register-monthly.ps1
```

## Tests

`npm test` runs every suite and both rehearsals in order, stopping at the first
failure (about 2.5 minutes, mostly the summary and the EVM rehearsal):

```sh
npm test
```

The chain is:

- `npm run test:docs` - this README and the Dockerfile: the test-chain and
  CI-job lists, the quoted `engines`/`packageManager` values, internal anchors,
  and the Dockerfile against the recipe shown above
- `npm run test:annotate` - a failed check becomes one escaped Actions error annotation
- `npm run test:toolchain` - the Node and npm declarations in `package.json`,
  and that every CI `setup-node` pin satisfies `engines.node`
- `npm run test:notify` - notifier against a fake webhook
- `npm run test:lock` - the run lock: exclusivity across processes, dead-run reclaim, refusal before network
- `npm run test:audit` - the audit appender: one durable line per entry, whole lines under contention
- `npm run test:secrets` - the scanner: seed phrases, WIF/xprv/EVM/PEM keys and real `.env` files
- `npm run test:hooks` - the installer behind `prepare`: it configures a clone, is
  idempotent, replaces a deliberate setting only after naming it, does nothing outside a
  checkout, and leaves `--no-verify` working for a commit and a push
- `npm run test:anchor` - the spend anchor: a shrunken audit log is refused, a grown one re-anchors
- `npm run test:watchdog` - the dead-man's switch and its alert channel
- `npm run test:summary` - summary against a fake JSON-RPC node, mempool API and webhook
- `npm run test:weekly` - ISO-week roll-up: totals, fees, trend, largest refill, skip and guard
- `npm run test:monthly` - calendar-month and YTD roll-ups, fees, skip and guard
- `npm run test:wallet` - BIP-39/84 derivation, xpub/tpub watch-only, key refusals
- `npm run test:sepolia-call` - Sepolia calldata sender: dry run, caps, wrong-chain refusal, live send
- `npm run test:status` - the status page, and its refusal to publish a secret
- `npm run test:upload` - SFTP upload against an in-process server, and the safety refusals
- `npm run test:publish` - refresh-then-upload, and a clean skip when SFTP is unconfigured
- `npm run rehearse` - EVM refill on a local Hardhat chain with fake funds
- `npm run rehearse:btc` - PSBT signing, independent signature check and refusals on a regtest-style network

The chain does not run these scripts:

- `npm run scan:secrets` - refuse to ship key material GitHub's own scanning cannot
  name: a BIP-39 seed phrase, a WIF or extended private key, an EVM private key, a
  PEM private key block, and a real `.env` file. Provider tokens such as Slack's
  are left to secret scanning and push protection, which match them against the
  provider. The BIP-39 spec vectors, Hardhat's dev mnemonic, `*.example` templates
  and placeholder values are exempt
- `npm run verify:tree` - clone HEAD into a temp directory, `npm ci` from the committed
  lockfile and run the whole suite there, so ignored files and uncommitted edits cannot
  influence the result; `--strict` refuses to run on a dirty tree and `--keep` leaves the
  checkout behind
- `npm run test:chain` - starts and stops the rehearsal chain, including a startup that
  fails after the node is serving; the Windows CI job runs it

Every script exits non-zero on failure and ends with a `... TESTS PASSED` or
`... REHEARSAL PASSED` banner. No real network, funds, webhook or `.env` secret is
used: the suites start loopback servers and use temporary state files, and read
only their own fixtures rather than the live audit log.

## Production dependency audit

CI fails on high or critical advisories in the packages that ship with the CLI:

```sh
npm run audit:prod
```

That is npm's own gate over the committed lockfile - it needs no install and no
code of ours. Development dependencies (hardhat and its tree) are out of scope:
they never ship with the CLI, and gating on them would make the check noisy
enough to be ignored. There is no allowlist and no bypass: a shipped advisory is
fixed by updating the package or pinning a patched release under `overrides`
(as `ws` and the optional `zod` peer are held today), and an advisory that truly
cannot be fixed means changing this gate deliberately in review rather than
silencing it quietly.

## Before a commit

`hooks/pre-commit` runs the scanner over exactly what is staged, so a commit that
carries a seed phrase, a private key or a real `.env` file never gets created. It
is on as soon as dependencies are installed: `npm install` and `npm ci` both run
`prepare`, which runs `install-hooks.mjs` and sets `core.hooksPath=hooks` in that
clone - locally, never globally, and it names any value it replaces. A clone
where that step was skipped (`npm ci --ignore-scripts`) can be switched on by
hand:

```sh
git config core.hooksPath hooks
```

CI is the enforcement: the same scanner runs over every tracked file on every
push and pull request, so a clone that skipped the command above, or a
`git commit --no-verify`, does not get a key past the branch. Secret scanning and
push protection are enabled on the repository as well, so a token GitHub
recognises is blocked at the push rather than on the next run; the scanner keeps
the shapes no provider pattern covers - PEM blocks and `0x` 32-byte keys - plus
this project's own wallet material. The templates stay usable: a path ending in
`.example` is never treated as a real environment file, `.env.example`'s all-zero
key is a recognised placeholder, and a phrase is exempt only if it is one of the
published BIP-39 spec vectors or Hardhat's documented dev mnemonic, matched by
hash rather than by text.

## Verifying before a push

`hooks/pre-push` runs `npm run verify:tree -- --strict`, so a push cannot leave
this machine from a dirty tree or from a commit that fails the suite. It is
enabled by the same install step as the commit hook (`install-hooks.mjs`). Note
the `--`: without it npm treats `--strict` as its own flag and the verifier runs
without it.

CI runs the suite on every push and pull request, in a fresh checkout of the
commit installed from the committed lockfile, so a clone without the hooks is
still held to it. What the hook adds is the refusal to check a tree that differs
from the commit being sent, and the answer before the push rather than after it.

Bypass a single commit or push with `git commit --no-verify` / `git push
--no-verify`. Expect several minutes for a push: the check clones the
repository, installs from the committed lockfile and runs the full suite inside
the clone.

## Continuous integration

`.github/workflows/test.yml` runs these jobs on every push and pull request, and
weekly on a schedule, each one answering a single question:

- **actionlint** (Linux) - lints expressions, matrix refs and job/step wiring.
- **toolchain** (Linux and Windows) - `npm run check:toolchain`, so a runner's
  Node floor and npm major satisfy the declaration on both platforms.
- **audit** (Linux) - `npm run audit:prod`, which is `npm audit --omit=dev
  --audit-level=high`: no high or critical advisory in a package that ships with
  the CLI.
- **test** (Linux) - the scanner over every tracked file, then `npm test` in the
  runner's own checkout.
- **node-floor** (Linux) - `npm test` on exactly Node 24.0.0, the `engines.node`
  floor, so a later 24.x patch cannot hide a compatibility problem.
- **node-lts** (Linux) - `npm test` on Node 26, the Active LTS (Lithium) as of
  2026-12-07, where the next upgrade will land.
- **gitless-install** (Linux) - `npm ci` in a tree with no `.git`: the
  installer's deliberate no-op keeps a git-less build installable.
- **docker-image** (Linux) - builds the Dockerfile recipe with a planted `.env`,
  a dummy `seed.txt` backup, a dummy WIF and a `node_modules` marker in the
  context: none are inside the built image, and `node wallet.mjs --help` exits
  0.
- **docker-runtime** (Linux) - builds the image, starts a container from it,
  and waits for its Dockerfile `HEALTHCHECK` to report `healthy`.
- **verify-tree** (Linux) - `npm run verify:tree -- --strict`: clones the commit,
  installs from the committed lockfile and runs the suite there.
- **windows-files** (Windows) - `npm run test:wallet`, whose win32 branch reads a
  real DACL through `icacls`, grants `BUILTIN\Users:R` and expects the refusal,
  removes it again, and checks that `--out` leaves owner-only ACLs naming the
  account. Those assertions do not exist on Linux, where the same suite takes the
  `chmod` branch instead, so this job is the only place the ACL code runs on the
  platform it was written for.
- **windows-chain** (Windows) - `npm run test:chain`: starts and stops the
  rehearsal chain and reads the process table to prove no node is left behind.
  Windows has no signals - Node emulates them with `TerminateProcess` - so the
  cleanup that stops a live chain child is different code from the POSIX path.
- **windows-hooks** (Windows) - `npm run test:hooks` where `git rev-parse` and
  `realpathSync` can disagree about drive-letter case and short names.

The Windows jobs run the same `npm ci` and the same scripts as the Linux ones;
what differs is the platform and the code paths that only exist on it.

A weekly scheduled run (Mondays 06:17 UTC, deliberately off the hour) and
`workflow_dispatch` execute the whole workflow - the Windows jobs and
`verify-tree` included, not just the suite, production audit and actionlint.
Scheduled runs require this workflow file on the default branch and cover only
that branch at its latest commit; runs can be delayed, or dropped under high
load. GitHub disables a schedule in a public repository after 60 days
without repository activity, and editing the cron in a commit or using the
Actions tab/API re-enables it - so set a calendar reminder. The schedule has its
own concurrency group: a running scheduled run is not cancelled by a push or a
newer scheduled run.

## Handling the secret

- The seed phrase *is* the wallet: anyone who reads it can spend the funds.
- `--show-key` prints a WIF key in plain text; only use it to import into
  software that asks for one, then destroy the output.
- Generated on a networked desktop means the secret passed through that machine.
  For real balances, generate on an offline machine or a hardware wallet.
- There is no recovery service. Lose the phrase, lose the coins.

## A note on the GitHub contributor list

The history was rewritten on 12-13 November 2026 (author and committer set to the
copyright holder, then the `Co-Authored-By: Codebuff` trailers removed) and
force-pushed. Afterwards the repository sidebar on GitHub kept listing two
contributors - `emeraldjewels4-rgb` and `codebuff-team` - for hours after the
trailers were gone.

That second entry is a stale cache on GitHub's side, not a fact about this
history. Evidence, rechecked on 2026-11-14, 26 hours after the rewrite:

- `graphs/contributors-data` returns a single contributor,
  `emeraldjewels4-rgb` (16 commits).
- Every commit on `master` is authored and committed by the copyright holder in
  `LICENSE`, and `git log --format=%B master | grep -ci 'co-authored-by'` prints
  `0`.
- `GET /contributors` refreshed while the sidebar did not: it first reported 11
  contributions, and by 2026-11-14 reported 16, matching the 16 commits on
  `master`, still for a single contributor.
- The sidebar's fragment, `contributors_list`, still served a byte-identical
  1,082-byte response naming `codebuff-team`, exactly as it did 26 hours
  earlier.

If the sidebar comes up again, compare it with `graphs/contributors-data`: if
that shows one contributor and the sidebar shows two, the discrepancy is on
GitHub's side and worth raising with their support quoting the observations
above.
