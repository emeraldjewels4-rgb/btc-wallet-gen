#!/usr/bin/env node
// DRAFT: the dry-run path needs an RPC endpoint that supports doge_getBalance.
// The live path is disabled: --live exits before any network call because UTXO
// selection and signing are not implemented, and the Tatum JSON-RPC gateway has
// no address-level UTXO listing.
/***
 * Dogecoin treasury refill bot.
 *
 * Tops up one target address from a treasury you control when the target
 * balance falls below a threshold. It spends only your confirmed UTXOs;
 * it cannot create funds.
 *
 * Safety model:
 *   - ONLY DRY RUN is supported. --live exits before any network call because
 *     UTXO selection and signing are not implemented, and the Tatum JSON-RPC
 *     gateway has no address-level UTXO listing.
 *   - Dry run validates the network addresses, parses amounts as whole
 *     satoshis, enforces the optional caps, and prints the plan.
 *   - Dry run needs an RPC endpoint with doge_getBalance. The public Tatum
 *     JSON-RPC gateway does not provide that method.
 *   - No local key management is used while live mode is disabled.
 *
 * Usage:
 *   node --env-file=.env doge-refill.mjs --to D9eW9b... --amount 10000 \
 *     --threshold 100000 --max-per-refill 50000 --total-budget 100000
 */

import { existsSync, readFileSync } from 'node:fs';
import * as bitcoin from 'bitcoinjs-lib';
import { createSlackNotifier, resolveSlackWebhooks } from './notify.mjs';
import { checkAnchor } from './spend-anchor.mjs';

// — config —
const AUDIT_DEFAULT = 'doge-refill-audit.jsonl';
const EXIT_REFUSED = 3;
const LIVE_DISABLED = '--live is disabled: UTXO selection and signing are not implemented, and the Tatum JSON-RPC gateway has no address-level UTXO listing';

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
  'audit-mismatch': 'spend anchor vs audit log',
};

// Tatum Dogecoin RPC gateway (same as doge.rpc.mjs)
const TATUM_DOGE_API = process.env.TATUM_DOGE_RPC_URL?.trim();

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

async function request(url, init = {}) {
  if (!url) throw new Error('TATUM_DOGE_RPC_URL is not set');
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${init.method ?? 'GET'} ${new URL(url).host} -> HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }
  return res;
}

// — human readable —
function satsToDoge(raw) {
  // raw is in satoshis, with 8 decimal places.
  const whole = raw / 100_000_000n;
  const frac = (raw % 100_000_000n).toString().padStart(8, '0');
  return `${whole}.${frac}`;
}

// — Tatum JSON-RPC helpers (matching doge.rpc.mjs) —
async function dogePost(method, params = []) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  const res = await request(TATUM_DOGE_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  const payload = await res.json();
  if (payload.error) {
    throw new Error(`${method}: ${payload.error.message ?? JSON.stringify(payload.error)}`);
  }
  return payload;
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

// — main tick —
async function tick(ctx) {
  const { to, amount, threshold, maxPerRefill, totalBudget, auditPath,
          minTreasury, notifier, treasuryAddress } = ctx;

  // 1. Ledger: read the real spent total for this network.
  const ledger = readSpent(auditPath, ctx.networkName);
  const spent = ledger.spent;

  // 2. Check target balance via Tatum
  const balanceRes = await dogePost('doge_getBalance', [to]);
  const rawBalance = BigInt(balanceRes.result || '0x0');
  const targetBalance = rawBalance; // already in 1e8 units

  log(`${ctx.networkName}: target ${to} holds ${satsToDoge(targetBalance)} DOGE, threshold ${satsToDoge(threshold)} DOGE`);

  if (targetBalance >= threshold) {
    log('above threshold, nothing to do');
    return 'idle';
  }

  // 3. Cap checks
  if (maxPerRefill !== null && amount > maxPerRefill) {
    return refuse(ctx, 'cap', `refill ${satsToDoge(amount)} DOGE exceeds the per-refill cap ${satsToDoge(maxPerRefill)} DOGE`);
  }

  if (totalBudget !== null) {
    // The anchor stops a deleted or truncated log from handing budget back.
    const verdict = checkAnchor({
      auditPath,
      chainKey: ctx.networkName,
      spent,
      label: ctx.networkName,
      unit: 'DOGE',
      format: satsToDoge,
    });
    if (verdict.status !== 'ok') {
      return refuse(ctx, 'audit-mismatch', verdict.reason, verdict.figures);
    }
    if (!ledger.complete) {
      return refuse(ctx, 'ledger', ledger.exists
        ? `cannot verify the ${ctx.networkName} budget: ${auditPath} has ${ledger.ignored} unreadable line(s)`
        : `cannot verify the ${ctx.networkName} budget: the audit file was not found at ${auditPath}`,
        'the budget check needs a complete local audit ledger');
    }
    if (spent + amount > totalBudget) {
      const remaining = spent < totalBudget ? totalBudget - spent : 0n;
      return refuse(ctx, 'budget',
        `budget on ${ctx.networkName} is spent - sent ${satsToDoge(spent)} DOGE of ${satsToDoge(totalBudget)} DOGE, this refill needs ${satsToDoge(amount)} DOGE`,
        `limit ${satsToDoge(totalBudget)} DOGE | spent ${satsToDoge(spent)} DOGE | remaining ${satsToDoge(remaining)} DOGE | requested ${satsToDoge(amount)} DOGE`);
    }
  }

  // 4. Treasury balance via Tatum
  const treasuryRes = await dogePost('doge_getBalance', [treasuryAddress]);
  const treasuryRaw = BigInt(treasuryRes.result || '0x0');
  const available = treasuryRaw;

  if (minTreasury !== null && available < minTreasury) {
    await notifier.alert(
      `low:${ctx.networkName}`,
      [`:warning: *treasury low (medium)* - dogecoin ${ctx.networkName}`,
       `treasury ${treasuryAddress} holds ${satsToDoge(available)} DOGE in confirmed balance, below the ${satsToDoge(minTreasury)} DOGE floor`,
       `target ${to}`,
       'mode DRY RUN | severity medium'].join('\n'));
  }

  // 5. Print the plan from the real audit ledger. Live signing is disabled.
  const capText = maxPerRefill === null
    ? 'per-refill none'
    : `per-refill ${satsToDoge(maxPerRefill)} DOGE`;
  const budgetText = totalBudget === null
    ? 'budget none'
    : `budget ${satsToDoge(totalBudget)} DOGE`;
  const ledgerText = !ledger.complete
    ? ledger.exists
      ? `at least ${satsToDoge(spent)} DOGE already sent on ${ctx.networkName}; ` +
        `${ledger.ignored} unreadable line(s) in ${auditPath} - total is incomplete`
      : `unknown - the audit file was not found at ${auditPath}`
    : `${satsToDoge(spent)} DOGE already sent on ${ctx.networkName} ` +
      `(${ledger.txids} tx from ${auditPath})`;
  log('DRY RUN - nothing signed or broadcast. Plan:');
  console.log(`  send      ${satsToDoge(amount)} DOGE -> ${to} on ${ctx.networkName}`);
  console.log(`  caps      ${capText}, ${budgetText}`);
  console.log(`  ledger    ${ledgerText}`);
  if (totalBudget !== null) {
    console.log(`  remaining ${satsToDoge(totalBudget - spent - amount)} DOGE of budget after this refill`);
  }
  log('dry run complete; live mode is disabled');
  return 'dry-run';
}

// — CLI entry —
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
  log(`REFUSING: ${reason}`);
  if (ctx.notifier.enabled) {
    const label = RULE_LABELS[key] ?? key;
    const lines = [
      `:rotating_light: *refill refused (high)* - dogecoin ${ctx.networkName}`,
      reason,
    ];
    if (figures) lines.push(figures);
    lines.push(`target ${ctx.to} | treasury ${ctx.treasuryAddress}`, `mode DRY RUN | severity high | rule ${key} (${label})`);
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
    maxPerRefillRaw: null,
    totalBudgetRaw: null,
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
  --network NAME        mainnet | testnet | regtest (default DOGEC_NETWORK or mainnet)
  --threshold AMOUNT    refill only when target holds less than this DOGE (default 0)
  --max-per-refill AMOUNT  hard cap for one refill
  --total-budget AMOUNT    hard cap on total sent per network (needs a complete audit log)
  --min-treasury AMOUNT   Slack alert when treasury drops below this floor
  --audit PATH          audit log path (default doge-refill-audit.jsonl);
                        PATH.state.json anchors the budget total
  --live                disabled until the live path is complete (otherwise dry run)
  -h, --help            show this help

Environment:
  DOGEC_TREASURY_ADDRESS  treasury Dogecoin address (required)
  DOGEC_NETWORK           network name (default mainnet)
  TATUM_DOGE_RPC_URL      Dogecoin JSON-RPC URL (required; must support doge_getBalance)
  DOGEC_MINTER_WIF        not used; live signing is disabled
  DOGEC_NOTIFIER          Slack webhook for alerts

Exit codes: 0 ok/no action, 1 usage or config error, 2 runtime error,
            3 refused by a safety rule.
`);
}

// — main —
async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.live) fail(LIVE_DISABLED, EXIT_REFUSED);

  if (!opts.to) fail('--to is required');
  if (!opts.amountRaw) fail('--amount is required');
  const amount = parseDogeArg('--amount', opts.amountRaw);
  const threshold = parseDogeArg('--threshold', opts.thresholdRaw, { allowZero: true }) ?? 0n;

  const networkName = String(opts.networkName).trim().toLowerCase();
  if (networkName !== 'mainnet' && networkName !== 'testnet' && networkName !== 'regtest') {
    fail(`unsupported network "${opts.networkName}" (use mainnet, testnet or regtest)`);
  }

  // Treasury address from env
  const treasuryAddress = (process.env.DOGEC_TREASURY_ADDRESS ?? '').trim();
  if (!treasuryAddress) {
    fail('DOGEC_TREASURY_ADDRESS is not set - put it in a git-ignored .env and run: node --env-file=.env doge-refill.mjs ...');
  }
  try {
    bitcoin.address.toOutputScript(treasuryAddress, DOGE_NETWORKS[networkName]);
  } catch {
    fail(`Treasury address "${treasuryAddress}" is not a valid ${networkName} Dogecoin address`);
  }

  const targetAddress = String(opts.to).trim();
  try {
    bitcoin.address.toOutputScript(targetAddress, DOGE_NETWORKS[networkName]);
  } catch {
    fail(`--to "${opts.to}" is not a valid ${networkName} Dogecoin address`);
  }
  if (targetAddress === treasuryAddress) fail('--to cannot be the treasury address itself');

  const maxPerRefill = opts.maxPerRefillRaw !== null ? parseDogeArg('--max-per-refill', opts.maxPerRefillRaw) : null;
  const totalBudget = opts.totalBudgetRaw !== null ? parseDogeArg('--total-budget', opts.totalBudgetRaw) : null;
  const minTreasury = opts.minTreasuryRaw !== null ? parseDogeArg('--min-treasury', opts.minTreasuryRaw) : null;

  const ctx = {
    to: targetAddress,
    amount,
    threshold,
    maxPerRefill,
    totalBudget,
    auditPath: opts.audit,
    networkName,
    treasuryAddress,
    minTreasury,
    notifier: createSlackNotifier(resolveSlackWebhooks()),
  };

  log(`treasury ${treasuryAddress}, network ${networkName}, mode DRY RUN`);

  let result;
  try {
    result = await tick(ctx);
  } catch (err) {
    fail(describe(err), 2);
  }
  process.exitCode = result === 'refused' ? EXIT_REFUSED : 0;
}

main().catch((err) => fail(describe(err), 2));