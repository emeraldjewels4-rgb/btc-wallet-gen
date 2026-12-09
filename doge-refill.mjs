#!/usr/bin/env node
/**
 * Dogecoin treasury refill bot.
 *
 * Tops up one target address from a treasury you control when the target
 * balance falls below a threshold. It reads only confirmed UTXOs and cannot
 * create funds.
 *
 * Safety model:
 *   - DRY RUN by default: nothing is signed or broadcast without --live.
 *   - --live requires explicit caps (--max-per-refill and --total-budget),
 *     a compressed P2PKH treasury WIF in DOGEC_TREASURY_WIF, and a confirmed
 *     Tatum balance unit in TATUM_BALANCE_UNIT (koinu or doge).
 *   - Refuses on cap/budget breach, insufficient UTXOs, an address that is
 *     invalid for the selected network, a WIF for the wrong network, an
 *     uncompressed WIF, or a send to the treasury itself.
 *   - Before a live refill, cross-checks Tatum's balance endpoint against the
 *     confirmed target UTXOs; a unit mismatch stops the run before signing.
 *   - Every signature is verified locally against the input script before the
 *     transaction is broadcast. The node also receives testmempoolaccept
 *     before sendrawtransaction.
 *   - The WIF is never printed, logged, or written to the audit file.
 *   - The audit log is the spend ledger. Its anchor stops a deleted or
 *     truncated log from handing the budget back.
 *
 * Usage:
 *   node --env-file=.env doge-refill.mjs --to D9eW9b... --amount 10000 \
 *     --threshold 100000 --max-per-refill 50000 --total-budget 100000
 *   add --live to sign and broadcast. See --help.
 */

import { existsSync, readFileSync } from 'node:fs';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from 'tiny-secp256k1';
import { ECPairFactory } from 'ecpair';
import { decode as decodeWif } from 'wif';
import { createSlackNotifier, resolveSlackWebhooks } from './notify.mjs';
import { appendAuditLine, takeRunLock } from './run-lock.mjs';
import { checkAnchor } from './spend-anchor.mjs';

const ECPair = ECPairFactory(ecc);

// — config —
const AUDIT_DEFAULT = 'doge-refill-audit.jsonl';
const EXIT_REFUSED = 3;
const DUST = 1_000_000n; // 0.01 DOGE, the Dogecoin Core dust limit
const DEFAULT_FEE_RATE = 1_000_000n; // 0.01 DOGE per 1000 bytes
const UTXO_SCAN_VALUE = '200000000000'; // Tatum's maximum totalValue in DOGE
const MAX_UTXO_CHECKS = 100; // bound the per-output confirmation calls

// Dogecoin address versions. Regtest uses the testnet prefixes.
const DOGE_NETWORKS = {
  mainnet: {
    messagePrefix: '\x19Dogecoin Signed Message:\n',
    bech32: 'doge',
    bip32: { public: 0x02facafd, private: 0x02fac398 },
    pubKeyHash: 0x1e,
    scriptHash: 0x16,
    wif: 0x9e,
  },
  testnet: {
    messagePrefix: '\x19Dogecoin Signed Message:\n',
    bech32: 'doge',
    bip32: { public: 0x02facafd, private: 0x02fac398 },
    pubKeyHash: 0x71,
    scriptHash: 0xc4,
    wif: 0xf1,
  },
};
DOGE_NETWORKS.regtest = DOGE_NETWORKS.testnet;

const RULE_LABELS = {
  cap: 'per-refill cap',
  budget: 'total spend budget',
  ledger: 'audit ledger',
  'treasury-low': 'treasury balance',
  'audit-mismatch': 'spend anchor vs audit log',
  'unit-mismatch': 'balance unit cross-check',
};

// Tatum public Data API. The gateway needs an API key on every request.
const TATUM_DATA_API = (process.env.TATUM_DATA_API_URL || 'https://api.tatum.io').replace(/\/+$/, '');
const TATUM_API_KEY = process.env.TATUM_API_KEY?.trim();
// The live API accepts the same chain id for the UTXO list and UTXO info.
const TATUM_CHAINS = { mainnet: 'doge-mainnet', testnet: 'doge-testnet' };
const TATUM_RPC = {
  mainnet: 'https://dogecoin-mainnet.gateway.tatum.io',
  testnet: 'https://dogecoin-testnet.gateway.tatum.io',
};

function fail(message, code = 1) {
  console.error(`error: ${message}`);
  process.exit(code);
}

function describe(error) {
  return error?.message || String(error);
}

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function redact(text) {
  if (!TATUM_API_KEY) return text;
  return text.split(TATUM_API_KEY).join('[redacted]');
}

async function request(url, init = {}) {
  if (!url) throw new Error('request URL is not set');
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  if (!res.ok) {
    const body = redact(await res.text().catch(() => ''));
    const error = new Error(`${init.method ?? 'GET'} ${new URL(url).host} -> HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
    error.status = res.status;
    throw error;
  }
  return res;
}

// — amounts ————————————————————————————————————————————————
function satsToDoge(raw) {
  const whole = raw / 100_000_000n;
  const frac = (raw % 100_000_000n).toString().padStart(8, '0');
  return `${whole}.${frac}`;
}

function dogeToSats(value, label = 'DOGE amount') {
  const text = String(value ?? '').trim();
  const match = /^(\d{1,15})(?:\.(\d{1,8}))?$/.exec(text);
  if (!match) throw new Error(`invalid ${label}: ${text || '(empty)'}`);
  return BigInt(match[1]) * 100_000_000n + BigInt((match[2] ?? '').padEnd(8, '0'));
}

// — Tatum Data API ————————————————————————————————————————————
async function tatumGet(path, params) {
  if (!TATUM_API_KEY) {
    throw new Error('TATUM_API_KEY is not set - create a Tatum API key and pass it in the environment');
  }
  const url = new URL(path, TATUM_DATA_API);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const res = await request(url.toString(), {
    headers: { accept: 'application/json', 'x-api-key': TATUM_API_KEY },
  });
  return res.json();
}

// UTXOs from the public indexer. Tatum documents value and valueAsString in
// DOGE, so convert each value with 8 decimals. The list has no confirmation
// field; getConfirmedUtxos checks every output with utxo/info.
async function getUtxos(address, networkName) {
  const chain = TATUM_CHAINS[networkName];
  if (!chain) throw new Error(`Tatum's public Data API does not support ${networkName}; use mainnet or testnet`);
  const data = await tatumGet('/v4/data/utxos', {
    chain,
    address,
    totalValue: UTXO_SCAN_VALUE,
  });
  if (!Array.isArray(data)) throw new Error('Tatum returned an invalid UTXO list');

  const seen = new Set();
  const utxos = [];
  for (const raw of data) {
    if (raw === null || typeof raw !== 'object') throw new Error('Tatum returned an invalid UTXO entry');
    const txHash = String(raw.txHash ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(txHash)) throw new Error('Tatum returned a UTXO with an invalid txid');
    const index = Number(raw.index);
    if (!Number.isSafeInteger(index) || index < 0 || index > 0xffffffff) {
      throw new Error('Tatum returned a UTXO with an invalid output index');
    }
    const key = `${txHash}:${index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const value = dogeToSats(raw.valueAsString ?? raw.value, 'UTXO value');
    if (value <= 0n) continue;
    utxos.push({ txHash, index, value });
  }
  return utxos;
}

// The Tatum balance endpoint's unit is not explicit in the public docs. Live
// mode requires TATUM_BALANCE_UNIT=koinu or doge, and this parser follows that
// confirmed unit. The UTXO list values are DOGE, so every balance is converted
// to smallest units before comparison. No unit is guessed from the value.
async function getBalance(address, networkName) {
  const chain = TATUM_CHAINS[networkName];
  if (!chain) throw new Error(`Tatum's balance API does not support ${networkName}; use mainnet or testnet`);
  const data = await tatumGet('/v4/data/blockchains/balance', { chain, address });
  if (data === null || typeof data !== 'object' || data.balance === undefined || data.balance === null) {
    throw new Error('Tatum returned an invalid balance');
  }
  return String(data.balance).trim();
}

function parseTatumBalance(raw, unit) {
  if (unit === 'koinu') {
    if (!/^\d+$/.test(raw)) return { error: 'expected a whole number in koinu' };
    return { sats: BigInt(raw), display: `${raw} koinu` };
  }
  if (unit === 'doge') {
    try {
      return { sats: dogeToSats(raw, 'Tatum balance'), display: `${raw} DOGE` };
    } catch {
      return { error: 'expected a DOGE amount with up to 8 decimal places' };
    }
  }
  throw new Error(`unsupported Tatum balance unit "${unit}"`);
}

// Tatum's UTXO list has no height or confirmation field. Check each output
// with utxo/info: height -1 means mempool, and 403 means already spent. Keep
// only height >= 0. A spent output means the list is stale, so abort. Any
// other failure also stops the run instead of guessing.
async function getConfirmedUtxos(address, networkName) {
  const infoChain = TATUM_CHAINS[networkName];
  if (!infoChain) throw new Error(`Tatum's UTXO info does not support ${networkName}; use mainnet or testnet`);
  const listed = await getUtxos(address, networkName);
  if (listed.length > MAX_UTXO_CHECKS) {
    throw new Error(`Tatum returned ${listed.length} UTXOs for ${address}; refusing to make more than ${MAX_UTXO_CHECKS} confirmation calls`);
  }
  const confirmed = [];
  let unconfirmed = 0;

  for (const utxo of listed) {
    let info;
    try {
      info = await tatumGet('/v4/data/blockchains/utxo/info', {
        chain: infoChain,
        hash: utxo.txHash,
        index: utxo.index,
      });
    } catch (err) {
      if (err?.status === 403) {
        throw new Error(`Tatum reports UTXO ${utxo.txHash}:${utxo.index} as spent; the index may be stale`);
      }
      throw err;
    }

    if (info === null || typeof info !== 'object') throw new Error('Tatum returned invalid UTXO info');
    if (String(info.hash ?? '').toLowerCase() !== utxo.txHash) {
      throw new Error(`Tatum returned UTXO info for the wrong txid: ${utxo.txHash}`);
    }
    if (Number(info.index) !== utxo.index) {
      throw new Error(`Tatum returned UTXO info for the wrong index: ${utxo.txHash}:${utxo.index}`);
    }
    if (String(info.address ?? '') !== address) {
      throw new Error(`Tatum returned UTXO info for the wrong address: ${utxo.txHash}:${utxo.index}`);
    }
    const height = Number(info.height);
    if (!Number.isSafeInteger(height)) {
      throw new Error(`Tatum returned UTXO info without a valid height: ${utxo.txHash}:${utxo.index}`);
    }
    if (height < 0) {
      unconfirmed += 1;
      continue;
    }
    confirmed.push(utxo);
  }

  return { utxos: confirmed, unconfirmed };
}

// — Tatum Dogecoin RPC ————————————————————————————————————————
async function dogeRpc(rpcUrl, method, params = []) {
  if (!TATUM_API_KEY) {
    throw new Error('TATUM_API_KEY is not set - live broadcasts need a Tatum API key');
  }
  if (!rpcUrl) throw new Error(`no Tatum RPC URL is set for ${method}`);
  const res = await request(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': TATUM_API_KEY },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const payload = await res.json();
  if (payload?.error) {
    throw new Error(`${method}: ${payload.error.message ?? JSON.stringify(payload.error)}`);
  }
  if (!payload || !('result' in payload)) throw new Error(`${method}: empty RPC response`);
  return payload.result;
}

// — selection and fees ————————————————————————————————————————
// A P2PKH input is at most 149 bytes, an output at most 35 bytes, and the
// transaction overhead is about 10 bytes. Rounding up keeps the fee sufficient.
function estimateSize(inputCount, outputCount) {
  return 10 + 149 * inputCount + 35 * outputCount;
}

function feeForSize(size, feeRatePerKb) {
  return (BigInt(size) * feeRatePerKb + 999n) / 1000n;
}

function selectInputs(utxos, amount, feeRate, outputCount) {
  const sorted = [...utxos].sort((a, b) => (a.value > b.value ? -1 : a.value < b.value ? 1 : 0));
  let sum = 0n;
  for (let i = 0; i < sorted.length; i += 1) {
    sum += sorted[i].value;
    const fee = feeForSize(estimateSize(i + 1, outputCount), feeRate);
    if (sum >= amount + fee) return { inputs: sorted.slice(0, i + 1), sum, fee };
  }
  return null;
}

function planTransaction(utxos, amount, feeRate) {
  const spendable = utxos.filter((utxo) => utxo.value >= DUST);
  const withChange = selectInputs(spendable, amount, feeRate, 2);
  if (withChange) {
    const change = withChange.sum - amount - withChange.fee;
    if (change >= DUST) return { ...withChange, change };
  }

  // Change would be dust: drop it and let the exact leftover go to the miner.
  // The one-output estimate is lower, so this selection can cover the amount
  // even when the two-output selection above could not.
  const noChange = selectInputs(spendable, amount, feeRate, 1);
  if (noChange) return { inputs: noChange.inputs, sum: noChange.sum, fee: noChange.sum - amount, change: 0n };
  return null;
}

async function resolveFeeRate(ctx) {
  if (ctx.feeRate !== null) {
    log(`fee rate ${satsToDoge(ctx.feeRate)} DOGE/kB (pinned)`);
    return ctx.feeRate;
  }
  if (ctx.dryRun) {
    ctx.feeRate = DEFAULT_FEE_RATE;
    log(`fee rate ${satsToDoge(DEFAULT_FEE_RATE)} DOGE/kB (default; live mode asks the node)`);
    return ctx.feeRate;
  }

  let rate = DEFAULT_FEE_RATE;
  try {
    const estimate = await dogeRpc(ctx.rpcUrl, 'estimatesmartfee', [2]);
    const raw = estimate?.feerate;
    if (raw === undefined || raw === null) {
      log('node fee estimate is unavailable; using the 0.01 DOGE/kB default');
    } else {
      const parsed = dogeToSats(String(raw), 'fee rate');
      if (parsed >= DEFAULT_FEE_RATE) rate = parsed;
      else log(`node fee estimate ${satsToDoge(parsed)} DOGE/kB is below the 0.01 DOGE/kB floor; using the floor`);
    }
  } catch (err) {
    log(`node fee estimate failed (${describe(err)}); using the 0.01 DOGE/kB default`);
  }
  ctx.feeRate = rate;
  log(`fee rate ${satsToDoge(rate)} DOGE/kB`);
  return rate;
}

// — transaction build and local verification —————————————————
function buildSignedTransaction(planned, treasury, to, amount, network) {
  const tx = new bitcoin.Transaction();
  tx.version = 1;
  tx.locktime = 0;

  for (const utxo of planned.inputs) {
    tx.addInput(Buffer.from(utxo.txHash, 'hex').reverse(), utxo.index);
  }

  tx.addOutput(bitcoin.address.toOutputScript(to, network), amount);
  if (planned.change > 0n) tx.addOutput(treasury.script, planned.change);

  for (let i = 0; i < planned.inputs.length; i += 1) {
    const hash = tx.hashForSignature(i, treasury.script, bitcoin.Transaction.SIGHASH_ALL);
    const signature = ecc.sign(hash, treasury.keyPair.privateKey);
    const encoded = bitcoin.script.signature.encode(signature, bitcoin.Transaction.SIGHASH_ALL);
    tx.setInputScript(i, bitcoin.script.compile([encoded, treasury.keyPair.publicKey]));
  }
  return tx;
}

// Verify every input and output before anything leaves the machine.
function verifySignedTransaction(tx, planned, treasury, to, amount, network) {
  if (tx.ins.length !== planned.inputs.length) return 'wrong number of inputs';
  const expectedOutputs = planned.change > 0n ? 2 : 1;
  if (tx.outs.length !== expectedOutputs) return 'wrong number of outputs';

  const targetScript = Buffer.from(bitcoin.address.toOutputScript(to, network));
  if (BigInt(tx.outs[0].value) !== amount) return 'wrong target amount';
  if (!Buffer.from(tx.outs[0].script).equals(targetScript)) return 'wrong target address';

  if (planned.change > 0n) {
    if (BigInt(tx.outs[1].value) !== planned.change) return 'wrong change amount';
    if (!Buffer.from(tx.outs[1].script).equals(Buffer.from(treasury.script))) return 'wrong change address';
  }

  for (let i = 0; i < planned.inputs.length; i += 1) {
    const input = planned.inputs[i];
    if (!Buffer.from(tx.ins[i].hash).equals(Buffer.from(input.txHash, 'hex').reverse())) {
      return `input ${i}: wrong previous txid`;
    }
    if (tx.ins[i].index !== input.index) return `input ${i}: wrong output index`;

    const chunks = bitcoin.script.decompile(tx.ins[i].script);
    if (!chunks || chunks.length !== 2) return `input ${i}: expected a P2PKH scriptSig`;
    const [signatureWithType, pubkey] = chunks;
    if (!(pubkey instanceof Uint8Array)) return `input ${i}: missing pubkey`;
    const pubkeyBytes = Buffer.from(pubkey);
    if (!pubkeyBytes.equals(Buffer.from(treasury.keyPair.publicKey))) {
      return `input ${i}: pubkey does not belong to the treasury`;
    }

    let decoded;
    try {
      decoded = bitcoin.script.signature.decode(Buffer.from(signatureWithType));
    } catch {
      return `input ${i}: malformed signature`;
    }
    if (decoded.hashType !== bitcoin.Transaction.SIGHASH_ALL) return `input ${i}: wrong sighash type`;

    const hash = tx.hashForSignature(i, treasury.script, decoded.hashType);
    let valid = false;
    try {
      valid = ecc.verify(hash, pubkeyBytes, decoded.signature);
    } catch (err) {
      return `input ${i}: signature check failed (${describe(err)})`;
    }
    if (!valid) return `input ${i}: invalid signature`;
  }
  return null;
}

// Total DOGE already sent on this network. A transaction can appear as
// submitted and then confirmed, so count each txid once. A missing, unreadable
// or malformed log is marked incomplete: the plan must not treat it as zero.
function readSpent(auditPath, networkName) {
  const ledger = { spent: 0n, txids: 0, ignored: 0, exists: false, complete: false };
  if (!existsSync(auditPath)) return ledger;
  ledger.exists = true;

  let text;
  try {
    text = readFileSync(auditPath, 'utf8');
  } catch {
    ledger.ignored = 1;
    console.error(`warning: the audit log ${auditPath} cannot be read; the spent total is incomplete`);
    return ledger;
  }

  const byTx = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.chain !== 'dogecoin' || entry.network !== networkName) continue;
      if (entry.status !== 'submitted' && entry.status !== 'confirmed') continue;
      const txid = String(entry.txid ?? entry.txHash ?? '').trim();
      if (!txid) throw new Error('missing txid');
      const rawAmount = entry.amountSats;
      const amountText = typeof rawAmount === 'string'
        ? rawAmount.trim()
        : Number.isSafeInteger(rawAmount) ? String(rawAmount) : '';
      if (!/^\d+$/.test(amountText)) throw new Error('amountSats must be a whole number');
      const amount = BigInt(amountText);
      const previous = byTx.get(txid);
      if (previous === undefined || amount > previous) byTx.set(txid, amount);
    } catch {
      ledger.ignored += 1;
    }
  }
  for (const amount of byTx.values()) ledger.spent += amount;
  ledger.txids = byTx.size;
  ledger.complete = ledger.ignored === 0;
  if (ledger.ignored > 0) {
    console.error(`warning: ${ledger.ignored} audit line(s) in ${auditPath} could not be read and are not counted`);
  }
  return ledger;
}

// — main tick —————————————————————————————————————————————————
async function tick(ctx) {
  const { to, amount, threshold, maxPerRefill, totalBudget, auditPath,
          minTreasury, notifier, treasuryAddress, treasury, networkName, network,
          balanceUnit } = ctx;

  // 1. Ledger: read the real spent total for this network.
  const ledger = readSpent(auditPath, networkName);
  const spent = ledger.spent;

  // 2. Check the target's confirmed UTXOs through Tatum's Data API. Threshold
  // values are explicit DOGE. Live mode later cross-checks the balance
  // endpoint against this confirmed total. A zero threshold can never trigger
  // a refill, so skip the API call.
  if (threshold === 0n) {
    log(`${networkName}: threshold is 0; target balance does not need a refill`);
    return 'idle';
  }
  const targetScan = await getConfirmedUtxos(to, networkName);
  if (targetScan.unconfirmed > 0) {
    log(`target ${to}: ignoring ${targetScan.unconfirmed} unconfirmed UTXO(s)`);
  }
  const targetBalance = targetScan.utxos.reduce((total, utxo) => total + utxo.value, 0n);
  log(`${networkName}: target ${to} holds ${satsToDoge(targetBalance)} DOGE in confirmed UTXOs, threshold ${satsToDoge(threshold)} DOGE`);

  if (targetBalance >= threshold) {
    log('above threshold, nothing to do');
    return 'idle';
  }

  // 3. Cap checks.
  if (maxPerRefill !== null && amount > maxPerRefill) {
    return refuse(ctx, 'cap', `refill ${satsToDoge(amount)} DOGE exceeds the per-refill cap ${satsToDoge(maxPerRefill)} DOGE`);
  }

  if (totalBudget !== null) {
    // The anchor stops a deleted or truncated log from handing budget back.
    const verdict = checkAnchor({
      auditPath,
      chainKey: networkName,
      spent,
      label: networkName,
      unit: 'DOGE',
      format: satsToDoge,
    });
    if (verdict.status !== 'ok') {
      return refuse(ctx, 'audit-mismatch', verdict.reason, verdict.figures);
    }
    if (!ledger.complete) {
      return refuse(ctx, 'ledger', ledger.exists
        ? `cannot verify the ${networkName} budget: ${auditPath} has ${ledger.ignored} unreadable line(s)`
        : `cannot verify the ${networkName} budget: the audit file was not found at ${auditPath}`,
        'the budget check needs a complete local audit ledger');
    }
    if (spent + amount > totalBudget) {
      const remaining = spent < totalBudget ? totalBudget - spent : 0n;
      return refuse(ctx, 'budget',
        `budget on ${networkName} is spent - sent ${satsToDoge(spent)} DOGE of ${satsToDoge(totalBudget)} DOGE, this refill needs ${satsToDoge(amount)} DOGE`,
        `limit ${satsToDoge(totalBudget)} DOGE | spent ${satsToDoge(spent)} DOGE | remaining ${satsToDoge(remaining)} DOGE | requested ${satsToDoge(amount)} DOGE`);
    }
  }

  // 4. Live safety gate: Tatum's balance endpoint must agree with the
  // confirmed target UTXOs. The parser follows the configured unit; no unit is
  // assumed. A decimal, invalid, or mismatched value stops the run before
  // inputs are selected or a transaction is signed. A confirmation between the
  // two reads can make this refuse; a refusal is safe, so it does not retry.
  if (!ctx.dryRun) {
    const rawBalance = await getBalance(to, networkName);
    const parsedBalance = parseTatumBalance(rawBalance, balanceUnit);
    if (parsedBalance.error) {
      return refuse(
        ctx,
        'unit-mismatch',
        `Tatum's balance endpoint returned "${rawBalance || '(empty)'}" for ${to}; ${parsedBalance.error}`,
        `balance endpoint ${rawBalance || '(empty)'} (${balanceUnit}) | confirmed UTXO sum ${targetBalance} (smallest units; 1 DOGE = 100000000)`,
      );
    }
    const endpointBalance = parsedBalance.sats;
    if (endpointBalance !== targetBalance) {
      const difference = endpointBalance > targetBalance
        ? endpointBalance - targetBalance
        : targetBalance - endpointBalance;
      return refuse(
        ctx,
        'unit-mismatch',
        `Tatum's balance endpoint and confirmed target UTXOs disagree for ${to}: endpoint ${parsedBalance.display} (${endpointBalance} smallest units), UTXOs ${targetBalance}`,
        `balance endpoint ${parsedBalance.display} (${endpointBalance} smallest units) | confirmed UTXO sum ${targetBalance} | difference ${difference} (smallest units; 1 DOGE = 100000000)`,
      );
    }
    log(`target ${to}: balance endpoint matches ${satsToDoge(targetBalance)} DOGE in confirmed UTXOs (${balanceUnit} balance)`);
  }

  // 5. Read confirmed treasury UTXOs once. They feed both the low-treasury
  // alert and input selection, so no balance endpoint is needed for treasury.
  const treasuryScan = await getConfirmedUtxos(treasuryAddress, networkName);
  if (treasuryScan.unconfirmed > 0) {
    log(`treasury ${treasuryAddress}: ignoring ${treasuryScan.unconfirmed} unconfirmed UTXO(s)`);
  }
  const treasuryUtxos = treasuryScan.utxos;
  const available = treasuryUtxos.reduce((total, utxo) => total + utxo.value, 0n);
  if (minTreasury !== null && available < minTreasury) {
    await notifier.alert(
      `low:${networkName}`,
      [`:warning: *treasury low (medium)* - dogecoin ${networkName}`,
       `treasury ${treasuryAddress} holds ${satsToDoge(available)} DOGE in confirmed UTXOs, below the ${satsToDoge(minTreasury)} DOGE floor`,
       `target ${to}`,
       `mode ${ctx.dryRun ? 'DRY RUN' : 'LIVE'} | severity medium`].join('\n'));
  }

  // 6. Select inputs. Dry run uses a pinned or default fee rate; live mode
  // asks the node after the ledger, cap, and balance-unit checks have passed.
  const feeRate = await resolveFeeRate(ctx);
  const dustUtxos = treasuryUtxos.filter((utxo) => utxo.value < DUST);
  if (dustUtxos.length > 0) {
    log(`ignoring ${dustUtxos.length} dust UTXO(s) below ${satsToDoge(DUST)} DOGE`);
  }

  const planned = planTransaction(treasuryUtxos, amount, feeRate);
  if (!planned) {
    const estimatedFee = feeForSize(estimateSize(treasuryUtxos.length, 2), feeRate);
    const needed = amount + estimatedFee;
    const shortfall = needed > available ? needed - available : 0n;
    return refuse(
      ctx,
      'treasury-low',
      `treasury ${treasuryAddress} has ${satsToDoge(available)} DOGE in UTXOs, which cannot cover ${satsToDoge(amount)} DOGE plus fees`,
      `needs about ${satsToDoge(needed)} DOGE (${satsToDoge(amount)} + fee ${satsToDoge(estimatedFee)}) | ` +
        `treasury holds ${satsToDoge(available)} DOGE | short by about ${satsToDoge(shortfall)} DOGE`,
    );
  }

  const size = estimateSize(planned.inputs.length, planned.change > 0n ? 2 : 1);
  const capText = maxPerRefill === null
    ? 'per-refill none'
    : `per-refill ${satsToDoge(maxPerRefill)} DOGE`;
  const budgetText = totalBudget === null
    ? 'budget none'
    : `budget ${satsToDoge(totalBudget)} DOGE`;
  const ledgerText = !ledger.complete
    ? ledger.exists
      ? `at least ${satsToDoge(spent)} DOGE already sent on ${networkName}; ` +
        `${ledger.ignored} unreadable line(s) in ${auditPath} - total is incomplete`
      : `unknown - the audit file was not found at ${auditPath}`
    : `${satsToDoge(spent)} DOGE already sent on ${networkName} ` +
      `(${ledger.txids} tx from ${auditPath})`;

  const planLines = [
    `  send      ${satsToDoge(amount)} DOGE -> ${to} on ${networkName}`,
    `  inputs    ${planned.inputs.length} UTXO(s), ${satsToDoge(planned.sum)} DOGE in`,
    `  fee       ${satsToDoge(planned.fee)} DOGE (${satsToDoge(feeRate)} DOGE/kB, ~${size} bytes)`,
    `  change    ${planned.change > 0n ? `${satsToDoge(planned.change)} DOGE back to treasury` : 'none (below dust, left to miners)'}`,
    `  caps      ${capText}, ${budgetText}`,
    `  ledger    ${ledgerText}`,
  ];
  if (totalBudget !== null) {
    planLines.push(`  remaining ${satsToDoge(totalBudget - spent - amount)} DOGE of budget after this refill`);
  }

  if (ctx.dryRun) {
    log('DRY RUN - nothing signed or broadcast. Plan:');
    for (const line of planLines) console.log(line);
    log('dry run complete - add --live to sign and broadcast');
    return 'dry-run';
  }

  // 7. Live: sign, verify every signature, ask the node to check the tx,
  // then broadcast. No key material is logged or written to the audit file.
  if (!treasury.keyPair) throw new Error('live mode has no treasury signing key');
  const tx = buildSignedTransaction(planned, treasury, to, amount, network);
  const problem = verifySignedTransaction(tx, planned, treasury, to, amount, network);
  if (problem) throw new Error(`local signature verification failed - ${problem}`);

  const requiredFee = feeForSize(tx.byteLength(), feeRate);
  if (planned.fee < requiredFee) {
    throw new Error(`fee ${satsToDoge(planned.fee)} DOGE is below the required ${satsToDoge(requiredFee)} DOGE`);
  }

  for (const line of planLines) console.log(line);
  const raw = tx.toHex();
  const txid = tx.getId();

  const checks = await dogeRpc(ctx.rpcUrl, 'testmempoolaccept', [[raw]]);
  const check = Array.isArray(checks) ? checks[0] : null;
  if (!check || check.allowed !== true) {
    throw new Error(`node rejected the transaction: ${check?.['reject-reason'] ?? 'no reason given'}`);
  }

  const accepted = await dogeRpc(ctx.rpcUrl, 'sendrawtransaction', [raw]);
  if (String(accepted).toLowerCase() !== txid) {
    throw new Error(`broadcast returned "${accepted}" instead of ${txid}`);
  }

  appendAuditLine(auditPath, {
    ts: new Date().toISOString(),
    chain: 'dogecoin',
    network: networkName,
    from: treasuryAddress,
    to,
    amountSats: amount.toString(),
    feeSats: planned.fee.toString(),
    feeRate: feeRate.toString(),
    inputs: planned.inputs.length,
    balanceUnit,
    txid,
    status: 'submitted',
  }, { log });

  log(`broadcast ${txid}`);
  if (notifier.enabled) {
    await notifier.alert(
      `sent:dogecoin:${networkName}:${txid}`,
      [`:white_check_mark: *refill sent* - dogecoin ${networkName}`,
       `${satsToDoge(amount)} DOGE -> ${to}`,
       `tx ${txid}`].join('\n'));
  }
  return 'sent';
}

// — CLI ——————————————————————————————————————————————————————
function parseDogeArg(name, raw, { allowZero = false } = {}) {
  if (raw === null || raw === undefined || raw === '') return null;
  const text = String(raw).trim();
  const match = /^(\d{1,15})(?:\.(\d{1,8}))?$/.exec(text);
  if (!match) {
    fail(`${name} must be a decimal DOGE amount with up to 8 decimal places, got "${raw}"`);
  }
  const sats = BigInt(match[1]) * 100_000_000n + BigInt((match[2] ?? '').padEnd(8, '0'));
  if (!allowZero && sats === 0n) fail(`${name} must be greater than zero`);
  return sats;
}

async function refuse(ctx, key, reason, figures = null) {
  log(`REFUSING: ${reason}${figures ? ` (${figures})` : ''}`);
  if (ctx.notifier.enabled) {
    const label = RULE_LABELS[key] ?? key;
    const lines = [
      `:rotating_light: *refill refused (high)* - dogecoin ${ctx.networkName}`,
      reason,
    ];
    if (figures) lines.push(figures);
    lines.push(`target ${ctx.to} | treasury ${ctx.treasuryAddress}`,
      `mode ${ctx.dryRun ? 'DRY RUN' : 'LIVE'} | severity high | rule ${key} (${label})`);
    await ctx.notifier.alert(`refused:${ctx.networkName}:${key}`, lines.join('\n'));
  }
  return 'refused';
}

function parseArgs(argv) {
  const opts = {
    to: null,
    amountRaw: null,
    thresholdRaw: null,
    networkName: process.env.DOGEC_NETWORK ?? 'mainnet',
    maxPerRefillRaw: process.env.DOGEC_MAX_REFILL ?? null,
    totalBudgetRaw: process.env.DOGEC_TOTAL_BUDGET ?? null,
    feeRateRaw: process.env.DOGEC_FEE_RATE ?? null,
    minTreasuryRaw: null,
    audit: AUDIT_DEFAULT,
    live: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) fail(`${arg} needs a value`);
      i += 1;
      return value;
    };

    if (arg === '-h' || arg === '--help') {
      usage();
      process.exit(0);
    } else if (arg === '--live') {
      opts.live = true;
    } else if (arg === '--to') {
      opts.to = next();
    } else if (arg === '--amount') {
      opts.amountRaw = next();
    } else if (arg === '--threshold') {
      opts.thresholdRaw = next();
    } else if (arg === '--network') {
      opts.networkName = next();
    } else if (arg === '--max-per-refill') {
      opts.maxPerRefillRaw = next();
    } else if (arg === '--total-budget') {
      opts.totalBudgetRaw = next();
    } else if (arg === '--fee-rate') {
      opts.feeRateRaw = next();
    } else if (arg === '--min-treasury') {
      opts.minTreasuryRaw = next();
    } else if (arg === '--audit') {
      opts.audit = next();
    } else {
      fail(`unknown argument "${arg}" (try --help)`);
    }
  }

  return opts;
}

function usage() {
  console.log(`Usage: node doge-refill.mjs --to ADDRESS --amount AMOUNT [options]

Required:
  --to ADDRESS          target Dogecoin address (valid for --network)
  --amount AMOUNT       amount in DOGE (e.g. 10000 = 10000 DOGE)

Options:
  --network NAME        mainnet | testnet | regtest (regtest cannot query Tatum)
  --threshold AMOUNT    refill only when target holds less than this DOGE (default 0)
  --max-per-refill AMOUNT  hard cap for one refill (required with --live)
  --total-budget AMOUNT    hard cap on total sent per network (required with --live)
  --fee-rate RATE       DOGE per 1000 bytes; minimum 0.01 (default 0.01 in
                        dry run, node estimate in live mode)
  --min-treasury AMOUNT   Slack alert when treasury drops below this floor
  --audit PATH          audit log path (default doge-refill-audit.jsonl);
                        PATH.state.json anchors the budget total
  --live                sign and broadcast; needs caps and a treasury WIF
  -h, --help            show this help

Live mode requires TATUM_BALANCE_UNIT=koinu or doge. It cross-checks Tatum's
balance endpoint against the confirmed target UTXOs before signing. A unit
mismatch refuses the refill.

Environment:
  DOGEC_TREASURY_ADDRESS  treasury Dogecoin address (required)
  DOGEC_TREASURY_WIF      compressed P2PKH WIF for the treasury (live only)
  DOGEC_NETWORK           network name (default mainnet)
  DOGEC_MAX_REFILL        default for --max-per-refill
  DOGEC_TOTAL_BUDGET      default for --total-budget
  DOGEC_FEE_RATE          default for --fee-rate
  TATUM_API_KEY           Tatum API key for the Data API and RPC (required)
  TATUM_DATA_API_URL      Data API base URL (default https://api.tatum.io)
  TATUM_DOGE_RPC_URL      Dogecoin RPC URL (default: Tatum mainnet/testnet gateway)
  TATUM_BALANCE_UNIT      koinu or doge; required with --live; no default.
                          Confirms the Tatum balance endpoint unit.
  DOGEC_NOTIFIER          Slack webhook for alerts

Exit codes: 0 ok/no action, 1 usage or config error, 2 runtime error,
            3 refused by a safety rule, 4 another run holds the lock.
`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (!opts.to) fail('--to is required');
  if (!opts.amountRaw) fail('--amount is required');
  const amount = parseDogeArg('--amount', opts.amountRaw);
  const threshold = parseDogeArg('--threshold', opts.thresholdRaw, { allowZero: true }) ?? 0n;

  const networkName = String(opts.networkName).trim().toLowerCase();
  if (networkName !== 'mainnet' && networkName !== 'testnet' && networkName !== 'regtest') {
    fail(`unsupported network "${opts.networkName}" (use mainnet, testnet or regtest)`);
  }
  const network = DOGE_NETWORKS[networkName];

  if (amount < DUST) fail(`--amount ${satsToDoge(amount)} DOGE is below the 0.01 DOGE dust limit`);

  // Treasury address from env.
  const treasuryAddress = (process.env.DOGEC_TREASURY_ADDRESS ?? '').trim();
  if (!treasuryAddress) {
    fail('DOGEC_TREASURY_ADDRESS is not set - put it in a git-ignored .env and run: node --env-file=.env doge-refill.mjs ...');
  }
  let treasuryScript;
  try {
    treasuryScript = bitcoin.address.toOutputScript(treasuryAddress, network);
  } catch {
    fail(`Treasury address "${treasuryAddress}" is not a valid ${networkName} Dogecoin address`);
  }

  const targetAddress = String(opts.to).trim();
  try {
    bitcoin.address.toOutputScript(targetAddress, network);
  } catch {
    fail(`--to "${opts.to}" is not a valid ${networkName} Dogecoin address`);
  }
  if (targetAddress === treasuryAddress) fail('--to cannot be the treasury address itself');

  const maxPerRefill = opts.maxPerRefillRaw !== null ? parseDogeArg('--max-per-refill', opts.maxPerRefillRaw) : null;
  const totalBudget = opts.totalBudgetRaw !== null ? parseDogeArg('--total-budget', opts.totalBudgetRaw) : null;
  const minTreasury = opts.minTreasuryRaw !== null ? parseDogeArg('--min-treasury', opts.minTreasuryRaw) : null;

  if (opts.live && (maxPerRefill === null || totalBudget === null)) {
    fail('--live needs explicit caps: pass --max-per-refill and --total-budget (or set DOGEC_MAX_REFILL and DOGEC_TOTAL_BUDGET)');
  }
  if (maxPerRefill !== null && amount > maxPerRefill) {
    fail(`--amount ${satsToDoge(amount)} DOGE is already above --max-per-refill ${satsToDoge(maxPerRefill)} DOGE`);
  }
  if (totalBudget !== null && amount > totalBudget) {
    fail(`--amount ${satsToDoge(amount)} DOGE is already above --total-budget ${satsToDoge(totalBudget)} DOGE`);
  }

  const balanceUnit = (process.env.TATUM_BALANCE_UNIT ?? '').trim().toLowerCase();
  if (opts.live) {
    if (!balanceUnit) {
      fail('TATUM_BALANCE_UNIT is not set - live mode is disabled until the Tatum balance unit is confirmed; set it to koinu or doge');
    }
    if (balanceUnit !== 'koinu' && balanceUnit !== 'doge') {
      fail(`TATUM_BALANCE_UNIT must be koinu or doge, got "${balanceUnit}"`);
    }
  }

  let feeRate = null;
  if (opts.feeRateRaw !== null) {
    feeRate = parseDogeArg('--fee-rate', opts.feeRateRaw);
    if (feeRate < DEFAULT_FEE_RATE) {
      fail(`--fee-rate must be at least ${satsToDoge(DEFAULT_FEE_RATE)} DOGE/kB`);
    }
  }

  if (opts.live && networkName === 'regtest') {
    fail('regtest has no Tatum RPC endpoint; use testnet or mainnet for live mode');
  }
  let rpcUrl = (process.env.TATUM_DOGE_RPC_URL ?? '').trim() || TATUM_RPC[networkName] || null;
  if (rpcUrl) rpcUrl = rpcUrl.replace(/\/+$/, '');
  if (opts.live) {
    if (!TATUM_API_KEY) fail('TATUM_API_KEY is not set - live mode needs a Tatum API key');
    if (!rpcUrl) fail(`no Tatum RPC URL for ${networkName}; set TATUM_DOGE_RPC_URL`);
    try {
      const parsed = new URL(rpcUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol');
    } catch {
      fail('TATUM_DOGE_RPC_URL must be an http(s) URL');
    }
  }

  // Build the signing treasury only in live mode. A WIF is never needed for a
  // dry run, and is never logged.
  let treasury = { address: treasuryAddress, script: treasuryScript };
  if (opts.live) {
    const rawWif = (process.env.DOGEC_TREASURY_WIF ?? '').trim();
    if (!rawWif) {
      fail('DOGEC_TREASURY_WIF is not set - live mode needs the compressed P2PKH treasury key');
    }
    let decoded;
    try {
      decoded = decodeWif(rawWif);
    } catch {
      fail('DOGEC_TREASURY_WIF is not a valid WIF key');
    }
    if (decoded.version !== network.wif) {
      fail(`DOGEC_TREASURY_WIF belongs to a different network (WIF version ${decoded.version}, ${networkName} expects ${network.wif})`);
    }
    if (!decoded.compressed) fail('DOGEC_TREASURY_WIF is uncompressed; use the compressed WIF');
    const keyPair = ECPair.fromPrivateKey(Buffer.from(decoded.privateKey), { network });
    const payment = bitcoin.payments.p2pkh({ pubkey: keyPair.publicKey, network });
    if (!payment.address || payment.address !== treasuryAddress) {
      fail(`DOGEC_TREASURY_WIF does not match treasury address ${treasuryAddress}`);
    }
    treasury = { address: treasuryAddress, script: payment.output, keyPair };
  }

  takeRunLock(opts.audit, { tool: 'doge-refill.mjs', log });

  const notifier = createSlackNotifier({ ...resolveSlackWebhooks(), log });
  const ctx = {
    to: targetAddress,
    amount,
    threshold,
    maxPerRefill,
    totalBudget,
    auditPath: opts.audit,
    networkName,
    network,
    treasuryAddress,
    treasury,
    minTreasury,
    feeRate,
    rpcUrl,
    dryRun: !opts.live,
    balanceUnit,
    notifier,
  };

  log(`treasury ${treasuryAddress}, network ${networkName}, mode ${opts.live ? 'LIVE' : 'DRY RUN'}`);
  log(notifier.describe());

  let result;
  try {
    result = await tick(ctx);
  } catch (err) {
    fail(describe(err), 2);
  }
  process.exitCode = result === 'refused' ? EXIT_REFUSED : 0;
}

main().catch((err) => fail(describe(err), 2));
