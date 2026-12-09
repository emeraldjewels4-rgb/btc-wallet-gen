# loveriver go-live runbook

Taking `LOVER` (mint-on-demand, no fixed supply; 5 admins + 9,999 holders; 66.6666 bps fee to an owner-controlled fee wallet) from this repo to BNB Smart Chain. Testnet first, always — the contract is operator-gated (owner = treasury) with unlimited mint-on-demand, so a compromised treasury key can mint unlimited supply; a mistake on mainnet is permanent.

All commands run from `loveriver/`.

## 0. Prep once

```bash
cd loveriver
npm install
npm run build
```

**Check:** prints `compiled LoverRiver with solc 0.8.28…` and `runtime bytecode 4.9 KiB`.

Install the pre-push secret check once per clone. Hooks live outside the working tree (in the hooks directory git reports below), so this is opt-in and must be repeated after a fresh clone:

```bash
h=$(git rev-parse --git-path hooks) && cp scripts/pre-push "$h/pre-push" && chmod +x "$h/pre-push"
```

**Check:** `"$(git rev-parse --git-path hooks)/pre-push"` prints `clean: …` and exits 0. From then on every `git push` runs `npm run scan:secrets` first — it scans everything the push would publish for wallet CSVs, private keys and keystore JSON, and refuses the push (exit 1, naming the file) if any turns up.

CI runs the same scan on every push and pull request, but a required check only blocks a merge on a pull request: under Settings → Branches → branch protection, require `test` and "Require a pull request before merging", merge `freebuff/wallet-test-umask` first, and add `secrets` only once this branch has merged — that job exists only here, so a PR cut off `master` can report `test` alone and would wait on a check it can never produce. None of it is in force yet: `master` reports `protected: false`, and `GET /repos/{owner}/{repo}/branches` is how to check that flag rather than assume.

`build/` is git-ignored, so **rebuild after every clone or dependency restore** — deploy and verification both read the artifact from there.

Encrypt the 10,004 keys at rest, before backing anything up:

```bash
npm run keystore -- encrypt
```

Type the passphrase twice (12+ characters, no echo). It writes one Web3 Secret Storage V3 keystore per address to `wallets/keystores/`, reads them back, and proves the passphrase opens the first and last wallet of each group. About 40 minutes at the default scrypt cost; `--n 131072` is stronger and slower, `--n 32768` faster.

The treasury key signs the deployment and then every transfer, so it is live for the whole distribution window — encrypt it too. This reads the plaintext key from `.env` and writes `wallets/treasury.keystore.json`:

```bash
npm run keystore -- encrypt-treasury
```

Then set `TREASURY_PRIVATE_KEY=wallets/treasury.keystore.json` in `.env` (or blank the line to use that path) and delete the plaintext key from it. Deploy and distribute prompt for the passphrase once per run and hold the key only in memory.

```bash
cp -r wallets/keystores /media/encrypted-offline-backup/
cp wallets/treasury.keystore.json /media/encrypted-offline-backup/
cp wallets/holders.json wallets/summary.json /media/encrypted-offline-backup/
chmod -R go-rwx /media/encrypted-offline-backup/keystores
```

**Check:** `find wallets/keystores -name '*.json' | wc -l` → 10,004 (5 admins, 9,999 holders). Keep the passphrase somewhere separate from that backup: without it the keystores are unreadable, with it the backup is the wallet set.

Before every push, run `npm run scan:secrets` — a clean result prints `clean: no wallet CSV, private key, keystore JSON, committed .env or seed phrase in anything a push would publish.` and exits 0.

Before deleting the fallback, prove every keystore is the wallet its filename claims — `encrypt` only spot-checks the first and last of each group:

```bash
npm run keystore -- verify
```

**Check:** `verified: 10004 keystores …` and exit 0. It prompts once and costs about as long as `encrypt` (~40 minutes), because it really does open every file. A keystore that does not decrypt, or that holds another wallet's key, is listed by filename and the command exits 1 — fix those before anything is deleted.

Once the backup opens, drop the plaintext CSVs — this only deletes them if every wallet has a keystore:

```bash
npm run keystore -- remove-plaintext
```

Distribution reads whichever form it finds and refuses to run if the keystore and CSV lists disagree. To spend a single wallet by hand:

```bash
npm run keystore -- decrypt --address 0x...   # writes wallets/0x....key, mode 0600
```

## 0b. Operator key hardening (multisig / timelock)

Because minting is unlimited and gated only by the owner, a single EOA treasury key is a single point of failure: anyone who holds it can mint unlimited supply. For production, put the operator behind a multisig and/or timelock rather than a hot EOA.

- **Multisig (e.g. Gnosis Safe):** deploy with `--treasury <safe-address>` so the Safe becomes `owner()`. Every `mint`/`payReward`/`batchPayReward`/`operatorTransfer` then requires M-of-N signatures. The Safe address is recorded in `deployments/<chainId>.json` as `treasury`.
- **Timelock (OpenZeppelin `TimelockController`):** make the Timelock the owner and the multisig the proposer/executor, so operator actions are queued for a delay (e.g. 48h) before execution, giving time to react to a compromised signer.
- **Hot-key compromise response:** since there is no pause or rescue, the only mitigation is rotating the owner. Plan this before launch: keep a recovery multisig as a separate owner candidate and document the transfer-ownership procedure.
- **Key hygiene:** keep the treasury key off the deploy machine once distribution is done; move remaining BNB out and retire the key.

## 0c. Mint cap (safer default)

The contract takes an immutable `cap` in the constructor. `0` means unlimited (the original behavior); any positive value bounds `totalSupply()` so minting cannot exceed the ceiling even if the key is compromised.

- **Default:** `npm run deploy` uses the planned total supply from `token.json` (69,999,999,991 tokens) as the cap. This is the safer default: rewards can be minted up to the declared allocation and no further.
- **Override:** `npm run deploy -- --chain bsc-testnet --live --cap 1000000000000000000` sets a custom cap (base units).
- **Uncapped:** `npm run deploy -- --chain bsc-testnet --live --uncapped` restores unlimited minting. Use only when you genuinely need unbounded supply.
- **Permanence:** the cap is `immutable`; it cannot be changed after deploy. Choose it deliberately. If you need a mutable ceiling, fork the contract to make `CAP` a storage variable guarded by a timelock instead.
- **Verification:** `npm run verify:input` ABI-encodes both `treasury` and `cap`; BscScan Exact Match requires both.

## 0d. Fees

Every mint and every transfer deducts **66.6666 bps (0.666666%)** in LOVER from the gross amount. The recipient receives the net and `feeWallet` receives the fee.

- **Rate:** immutable on-chain constants `FEE_NUMERATOR = 666_666` and `FEE_DENOMINATOR = 100_000_000` (66.6666 bps). There is no owner setter for the rate; a change requires redeployment.
- **Floor:** `FEE_FLOOR = 1` wei of fee. A nonzero transfer that would yield 0 fee yields at least 1 wei, preventing dust-balancing evasion. A zero transfer still pays 0. The floor is applied on-chain in `feeFor`.
- **Wallet:** `feeWallet` defaults to the treasury at deploy time. The owner can change it with `setFeeWallet(address)`; a non-owner call, the zero address and the token address itself all revert. The new wallet becomes fee-exempt automatically. Set a separate wallet **before** the first payout: changing it after distribution splits historical fees across wallets, and `audit.mjs` checks only the current fee wallet against all fees, so it will fail until the fees are reconciled.
- **Exemption:** `isFeeExempt(address)` is true for the treasury and fee wallet by default; the owner can exempt/un-exempt any address with `setFeeExempt(address,bool)`. Exempt addresses move tokens without incurring the fee, which keeps DEX pools/routers and treasury operations from being drained. Use the `*SupportingFeeOnTransferTokens` router variants for non-exempt pools.
- **Amounts:** 6,999,999 gross → 46,666.61333334 fee → 6,953,332.38666666 net. 1,401,998 gross → 9,346.64398668 fee → 1,392,651.35601332 net. The full planned distribution accrues 466,666,199.94 in fees and pays 69,533,333,791.06 net.
- **Audit:** `npm run audit` reads `feeWallet`, `FEE_NUMERATOR` and `FEE_DENOMINATOR`, expects each recipient's **net** balance, checks that `totalSupply` equals the gross paid, and expects the fee wallet (or treasury, when it is the fee wallet) to hold the accumulated fees.
- **Deploy record:** `deployments/<chainId>.json` includes `feeWallet`, `feeNumerator` and `feeDenominator` so the deployment can be checked without the ABI.

## 1. Deploy to testnet (Chapel, chain 97)

```bash
cp .env.example .env
```

Set in `.env`:

```
BSC_RPC_URL=https://bsc-testnet-dataseed.bnbchain.org
TREASURY_PRIVATE_KEY=0x…        # fund this address with tBNB
```

Get tBNB from the official faucet, <https://www.bnbchain.org/en/testnet-faucet>: 0.3 tBNB per address per 24h, and the address must hold ≥0.002 BNB on mainnet as an anti-bot check. If that's a problem, the QuickNode, Chainstack or Chainlink BSC faucets don't require it. One drip covers the whole rehearsal (deploy ≈0.001 tBNB, all 10,004 recipients ≈0.016–0.031 tBNB).

```bash
npm run deploy -- --chain bsc-testnet          # dry run
npm run deploy -- --chain bsc-testnet --live
```

**Check:**
- dry run shows the right `deployer`/`treasury` and `BNB Smart Chain Testnet (97)`
- live run prints `verified name=loveriver symbol=LOVER decimals=18 supply=0 cap=69999999991000000000000000000` (mint-on-demand: supply starts at zero; cap bounds it)
- `deployments/97.json` exists
- <https://testnet.bscscan.com/token/ADDRESS> shows total supply 0 and the treasury holding 0 tokens (mint-on-demand: supply starts at zero; token indexing can lag a minute)

## 2. Verify the source on testnet BscScan

```bash
npm run verify:input -- --chain bsc-testnet
```

**Check:** prints `compiler v0.8.28+commit.7893614a`, `contracts/LoverRiver.sol:LoverRiver`, and 64 hex characters of constructor args. This writes `build/standard-json-input.json` and `build/constructor-args.txt`; that input reproduces the deployed bytecode exactly.

In the explorer, open `https://testnet.bscscan.com/address/ADDRESS#code` → **Verify and Publish**:

| Field | Value |
|---|---|
| Compiler Type | Solidity (Standard-Json-Input) |
| Compiler Version | v0.8.28+commit.7893614a |
| License | MIT |
| Standard JSON Input | upload `build/standard-json-input.json` |
| Constructor Arguments | paste the contents of `build/constructor-args.txt` (no `0x`) |

**Check:** "Successfully generated ByteCode and ABI", the green **Exact Match** badge, and **Read Contract → name** returns `loveriver`.

API alternative — Etherscan V2, one key for all chains, but its chain list marks BNB (56 and 97) as paid-plan only; on the free tier use the UI:

```bash
ADDR=$(node -p 'require("./deployments/97.json").address')
curl -s "https://api.etherscan.io/v2/api?chainid=97" \
  -d module=contract -d action=verifysourcecode \
  -d apikey="$ETHERSCAN_API_KEY" \
  -d contractaddress="$ADDR" \
  -d "contractname=contracts/LoverRiver.sol:LoverRiver" \
  -d codeformat=solidity-standard-json-input \
  -d "compilerversion=v0.8.28+commit.7893614a" \
  -d licenseType=3 \
  --data-urlencode "constructorArguements@build/constructor-args.txt" \
  --data-urlencode "sourceCode@build/standard-json-input.json"
```

Poll with the returned `guid`:

```bash
curl -s "https://api.etherscan.io/v2/api?chainid=97&module=contract&action=checkverifystatus&apikey=$ETHERSCAN_API_KEY&guid=GUID"
```

(`constructorArguements` is Etherscan's own spelling — keep the typo.)

## 3. Rehearse distribution on testnet

### 3a. One command, no testnet, no funding

```bash
npm run rehearse
```

That starts a throwaway chain in-process, deploys the real contract to it, sends the 10-wallet rehearsal set, reruns the distribution to prove it resumes without paying twice, and audits the result from the chain — about five seconds, no tBNB, no key, nothing left behind.

The audit runs **twice**, because there are two ways it reads balances. With a multicall3 contract at the canonical address it batches, which is what BSC does; with none it reads one `balanceOf` at a time, which is what a private node or a dev chain gets. A bare local chain only has the second, so the rehearsal installs a multicall3 stub at `0xcA11bde05977b3631167028862bE2a173976CA11` for the first pass and removes it for the second. Both must confirm the same balances.

**Check:** ends `rehearsal passed: deploy, ten transfers, a resume that sent nothing, and two audits that matched - one through multicall3 and one through individual balanceOf calls.` with exit 0, and above it:

- `=== audit, with multicall3 (the path BSC takes)` → `mode multicall3 at 0xca11…`, `read 10 balances in 1 RPC call(s)`, `paid 10/10`, `confirmed:`
- `=== audit again, without multicall3 (the fallback)` → `mode individual balanceOf calls (no multicall3 at 0xca11…)`, `read 10 balances in 10 RPC call(s)`, `paid 10/10`, `confirmed:`

It works in `wallets/rehearse-tmp/` with a chain-local treasury, restores an existing `deployments/97.json` (or removes the one it wrote), and deletes the temp wallets at the end. `npm run rehearse -- --keep` leaves both in place when something fails and you want to look. Run it after any change to the scripts and before a real distribution.

### 3b. The same path by hand, on real testnet

The run above proves the scripts; this one proves your `.env`, RPC, funded treasury and the explorer side. The real set is 10,004 recipients paid in 21 batched transactions, too slow to repeat while you are still learning the script, so make a throwaway set of 2 admins + 8 holders in its own folder, with the real per-wallet amounts:

```bash
npm run wallets -- --rehearsal
```

**Check:** `10 wallets` and `total 58803988 / supply 69999999991 tokens (rehearsal set, the rest stays in the treasury)`.

Then run that set through the exact same commands. `--rehearsal` is what lets a set that does not add up to the supply through; without it the script still refuses:

```bash
npm run distribute -- --chain bsc-testnet --wallets wallets/rehearsal --rehearsal          # dry run
npm run distribute -- --chain bsc-testnet --wallets wallets/rehearsal --rehearsal --live
npm run distribute -- --chain bsc-testnet --wallets wallets/rehearsal --rehearsal --live   # again
```

**Check:**
- the dry run prints `mode rehearsal: this set pays 58803988000000000000000000 of …` and all 10 transfers, then `add --live to send.`
- the live run gets the treasury key (one passphrase prompt), and ends `done: 10 transfers this run, 10/10 recipients paid`
- the rerun prints `recipients 10 (10 already sent, 0 pending)` and ends `done: 0 transfers this run, 10/10 recipients paid`
- `npm run audit -- --chain bsc-testnet --wallets wallets/rehearsal` → `paid 10/10`, `unpaid`/`short`/`overpaid`/`unreadable` all 0, treasury holding the accumulated fees (the fee wallet defaults to the treasury), exit 0

`--rehearsal` is refused with `--chain bsc`, so it can never be used on mainnet. The rehearsal set keeps its own state file in `wallets/rehearsal/`, so it does not touch the real run's progress. Delete `wallets/rehearsal/` once the real distribution is underway.

### 3c. The real set, at real scale

Admins are paid first, then holders in file order. Do the admin batch on its own so every later chunk is a clean 500 × 6,999,999 gross:

```bash
npm run distribute -- --chain bsc-testnet --limit 5            # dry run
npm run distribute -- --chain bsc-testnet --limit 5 --live
npm run distribute -- --chain bsc-testnet --limit 50           # preview next 50
npm run distribute -- --chain bsc-testnet --limit 50 --live
```

**Check:**
- `node -e 'const fs=require("node:fs");const f=fs.readdirSync("wallets").find((n)=>n.startsWith("distribute-state.97-"));console.log(Object.keys(JSON.parse(fs.readFileSync("wallets/"+f)).sent).length)'` → 5, then 55
- supply grows as rewards are minted: 5 admins are minted 1,401,998 gross each (1,392,651.35601332 net), then 50 holders 6,999,999 gross each (6,953,332.38666666 net); the fee wallet (treasury by default) accrues the fees
- each new admin address holds 1,392,651.35601332 and each new holder 6,953,332.38666666 on the explorer
- treasury still has BNB for gas
- `npm run audit -- --chain bsc-testnet` reports `paid 55/10004` with `short`, `overpaid` and `unreadable` at 0 — the rest are unpaid because the rehearsal stops at 55, so it exits 1 by design

A full testnet run of all 10,004 wallets is optional — it costs ~0.016–0.031 tBNB and a couple of hours, and the small-set rehearsal above has already exercised the same code. If you want the real set on testnet too, drop `--wallets` and `--rehearsal` and run the same commands.

`wallets/distribute-state.<chainId>-<token>.json` records each transfer right after it confirms. The scope is in the name, so the testnet rehearsal cannot make the mainnet run read as already paid; keep the file, and rerunning the same command skips paid addresses and resumes at the next one.

## 4. Fund mainnet gas

Recipients are paid through `batchPayReward` (mint-on-demand), up to 500 per transaction, so the 10,004 recipients take 21 transactions rather than 10,004.

Per transaction, re-measured on a local chain at the real amounts (1,401,998 admin, 6,999,999 holder, `batchPayReward`):

- deploy: ~1,230,000 gas
- first 5-admin batch: ~225,000 gas (~45,000 per recipient; every balance is new)
- full 500-recipient batch: ~15,500,000 gas (~31,000 per recipient)

Minting costs slightly more than a pure transfer (~15.50M vs ~14.60M for `batchTransfer`) because each recipient's balance is created rather than moved and every payout also moves a fee, but both sit well inside the ~30M block gas limit, which is why the batch size is capped at 500.

Total for the real run: ~1.23M (deploy) + ~225k (5 admins) + 19 full batches of ~15.50M + one 499-recipient batch of ~15.47M ≈ **~311M gas**. At BSC's ~0.05–0.1 gwei that is **~0.016–0.031 BNB**, and the deploy adds a rounding error on top. Send **0.2 BNB** to the treasury anyway, so a gas-price spike or a resumed rerun cannot run dry.

**Check:** `https://bscscan.com/address/TREASURY` shows the BNB balance before you deploy.

## 5. Deploy to mainnet

In `.env`, switch `BSC_RPC_URL` to a mainnet endpoint (`https://bsc-dataseed.binance.org` or your provider) and keep the same `TREASURY_PRIVATE_KEY`.

```bash
npm run deploy -- --chain bsc          # dry run
npm run deploy -- --chain bsc --live
```

**Check:** dry run says `BNB Smart Chain (56)` and the supply line is right — then confirm the live output shows the same read-back line, `deployments/56.json` exists, and the token page at `https://bscscan.com/token/ADDRESS` shows 0 (mint-on-demand: supply starts at zero and grows as rewards are paid).

## 6. Verify the source on mainnet

```bash
npm run verify:input -- --chain bsc
```

Same Verify and Publish flow on `https://bscscan.com/address/ADDRESS#code`, same compiler version and the same two files.

**Check:** Exact Match, constructor decodes to your treasury, name is `loveriver`.

## 7. Distribute on mainnet, in chunks

```bash
npm run distribute -- --chain bsc --limit 5              # admins, preview
npm run distribute -- --chain bsc --limit 5 --live
npm run distribute -- --chain bsc --limit 500            # preview next 500 holders
npm run distribute -- --chain bsc --limit 500 --live
```

After each chunk of 500:

- state count rises by 500
- supply grows by **3,499,999,500** gross (500 × 6,999,999) as rewards are minted; each holder receives 6,953,332.38666666 net and the fee wallet accrues 46,666.61333334 per holder
- one sampled holder has 6,953,332.38666666

Repeat until 10,004 recipients are paid, or drop `--limit` to run the remainder in one go — recipients are sent in batches of up to 500 per transaction, so a full run is a few dozen transactions rather than 10,004.

The 500 cap is not arbitrary: a full 500-recipient `batchPayReward` measured ~15.50M gas against a ~30M block gas limit on a local chain at the real amounts, leaving ~14.5M of headroom for calldata and node variance. Raising it to squeeze out a transaction risks a batch that cannot fit in a block, which strands that chunk mid-run. Do not change `BATCH_SIZE` in `distribute.mjs` without re-measuring (use `scripts/measure-gas.mjs`).

If a batch reverts instead of confirming, it paid nobody — the whole batch is atomic — so the state file is untouched and the same recipients are still pending. To isolate the cause: split the pending set into smaller batches (halve the `--limit`, or edit a copy of the recipient list), rerun the smaller batch, and compare the failing subset against `npm run audit` output to find the bad address (zero address, or a recipient whose transfer would overflow). Fix or drop that address, then rerun the original batch size.

## 8. Final state

Confirm it from the chain rather than from the distribution run's own log:

```bash
npm run audit -- --chain bsc
```

**Check:** `paid 10004/10004`, `unpaid`, `short`, `overpaid` and `unreadable` all 0, treasury/fee wallet at their expected fee balances, `supply` equal to the gross paid, and a last line starting `confirmed:` with exit 0. Any wallet that does not match is printed by address and the command exits 1; `--batch 500` is the multicall size, `--token` and `--treasury` override the deployment record.

The `mode` line says how it reads balances: `multicall3 at 0xcA11…` normally, or `individual balanceOf calls` on a node without multicall3 (a local dev chain, a private node) — same result, 10,004 calls instead of 21, so it takes minutes rather than seconds. A multicall that fails mid-run drops to individual calls for the rest of that run and says so.

- `totalSupply` = 69,999,999,991 (the planned allocation, minted on demand during distribution)
- Holders tab = 10,004 addresses
- Fee wallet (treasury unless a separate fee wallet was set) holds ~466,666,199.94 LOVER of accumulated fees; treasury holds 0 if it is not the fee wallet
- State file has 10,004 entries
- Spot-check three holders (6,953,332.38666666 net) and one admin (1,392,651.35601332 net)
- Source verified on BscScan

## If something goes wrong

- **Chunk stops mid-run:** read the printed reason, then rerun the identical command. Progress is saved per transfer, so nothing is paid twice.
- **A `batchTransfer` reverts:** no recipient in that batch was paid (the batch is atomic), so the state file is unchanged and the same recipients stay pending. Split the pending set into smaller batches, rerun, and compare the failing subset against `npm run audit` output to find the bad address (zero address, or a transfer that would overflow); fix or drop it, then return to the 500 cap. Do not raise `BATCH_SIZE` to work around it — the 500 cap is measured at ~15.50M gas against a ~30M block limit.
- **Transaction stuck:** wait for it to confirm or replace it at the same nonce before rerunning; the script re-reads the nonce from `pending` at the start of each run.
- **Wrong balance arithmetic:** stop and compare the state file against the explorer before sending anything else.
- **Anything else on mainnet:** the treasury key is the operator and can mint unlimited supply; tokens already minted cannot be pulled back — this is why steps 1–3 exist and why the treasury key must be retired after launch.

After launch, retire the treasury key: it sat in `.env` on this machine, so treat it as hot and move any remaining BNB out.
