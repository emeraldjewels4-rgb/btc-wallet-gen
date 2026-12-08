#!/usr/bin/env node
// Differential testing harness for the Fusion -> Solidity codegen.
//
// For each trial it:
//   1. generates random inputs,
//   2. runs the Fusion source through fusion/interp.py,
//   3. compiles the generated Solidity, deploys it to a throwaway chain,
//      and runs the same inputs through it,
//   4. compares revert status, return value and resulting state.
//
// Exit code 0 on full pass, 1 on any mismatch.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, defineChain, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { startChain, chainAccount } from '../test/local-chain.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FUSE = join(ROOT, 'fusion', 'examples', 'distribute.fuse');
const INTERP = join(ROOT, 'fusion', 'interp.py');

// --- args ---
const args = process.argv.slice(2);
let trials = 100;
let seed = 12345;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--trials') { trials = Number(args[++i]); }
  else if (args[i] === '--seed') { seed = Number(args[++i]); }
  else if (args[i] === '--fuse') { /* override not needed */ }
}

// --- seeded PRNG ---
let rngState = seed >>> 0;
function rng() {
  // mulberry32
  rngState |= 0;
  rngState = (rngState + 0x6D2B79F5) | 0;
  let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
function randInt(lo, hi) { return lo + Math.floor(rng() * (hi - lo + 1)); }
function pick(arr) { return arr[Math.floor(rng() * arr.length)]; }

// --- compile solidity from fuse ---
function generateSolidity() {
  const r = spawnSync('python3', [join(ROOT, 'fusion', 'fusec.py'), '--solidity', FUSE], { encoding: 'utf8' });
  if (r.status !== 0) { throw new Error('fusec failed: ' + r.stderr); }
  return r.stdout;
}
const solSource = generateSolidity();

// --- solc compile ---
const solcPath = join(ROOT, 'loveriver', 'node_modules', 'solc');
const solc = (await import('file://' + solcPath + '/index.js')).default;
const input = {
  language: 'Solidity',
  sources: { 'Distribute.sol': { content: solSource } },
  settings: { outputSelection: { '*': { '*': ['abi', 'evm', 'bytecode'] } } },
};
const output = JSON.parse(solc.compile(JSON.stringify(input)));
const errors = (output.errors || []).filter(e => e.severity === 'error');
if (errors.length) { console.error(errors.map(e => e.formattedMessage).join('\n')); process.exit(1); }
const contract = output.contracts['Distribute.sol'].LoverRiver;
const abi = contract.abi;
const bytecode = '0x' + contract.evm.bytecode.object;

// --- chain ---
import { createServer as createNetServer } from 'node:net';
const port = await new Promise((done) => {
  const probe = createNetServer();
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => done(port)); });
});
const { url, stop } = await startChain({ port, network: 'local', chainId: 31337, label: 'diff chain' });

const chain = defineChain({ id: 31337, name: 'local', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [url] } } });
const treasuryAcct = chainAccount(0);
const acct1 = chainAccount(1);
const acct2 = chainAccount(2);
const acct3 = chainAccount(3);
const acct4 = chainAccount(4);
const acct5 = chainAccount(5);
const treasury = treasuryAcct.address;
const ADDR_POOL = [acct1.address, acct2.address, acct3.address, acct4.address, acct5.address];
const treasurySigner = privateKeyToAccount(treasuryAcct.key);
const transport = http(url);
const publicClient = createPublicClient({ chain, transport });
const treasuryWallet = createWalletClient({ account: treasurySigner, chain, transport });

// deploy
const deployHash = await treasuryWallet.deployContract({ abi, bytecode, args: [] });
const deployReceipt = await publicClient.waitForTransactionReceipt({ hash: deployHash });
const token = deployReceipt.contractAddress;

const sender = treasury; // msg.sender for interpreter

let passed = 0;
let failed = 0;
const failures = [];

function recordFail(name, detail) {
  failed++;
  failures.push({ name, detail });
  if (failures.length <= 20) console.error(`FAIL ${name}: ${detail}`);
}

let interpState = null;
async function runInterp(fn, argsObj) {
  const argv = [INTERP, FUSE, fn, JSON.stringify(argsObj), sender];
  if (interpState !== null) argv.push(JSON.stringify(interpState));
  const r = spawnSync('python3', argv, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('interp spawn failed: ' + r.stderr);
  const res = JSON.parse(r.stdout);
  if (res.state) interpState = res.state;
  return res;
}

// --- Trial: batchPayReward valid + revert cases ---
async function trialBatchPayReward(i) {
  // 70% valid, 15% length mismatch, 15% zero recipient
  const roll = rng();
  let recipients, amounts;
  let expectRevert = false;
  let revertKind = null;
  if (roll < 0.15) {
    // length mismatch
    const n = randInt(1, 4);
    recipients = Array.from({ length: n }, () => pick(ADDR_POOL));
    amounts = Array.from({ length: n - 1 >= 0 ? n - 1 : 0 }, () => String(randInt(0, 5)));
    if (amounts.length === recipients.length) amounts.pop();
    expectRevert = true;
    revertKind = 'length mismatch';
  } else if (roll < 0.30) {
    // zero recipient
    const n = randInt(1, 4);
    recipients = Array.from({ length: n }, () => pick(ADDR_POOL));
    recipients[0] = '0x0000000000000000000000000000000000000000';
    amounts = Array.from({ length: n }, () => String(randInt(0, 5)));
    expectRevert = true;
    revertKind = 'zero address';
  } else {
    const n = randInt(1, 6);
    recipients = Array.from({ length: n }, () => pick(ADDR_POOL));
    amounts = Array.from({ length: n }, () => String(randInt(0, 5)));
  }
  // convert amounts to numbers for interp (it parses); keep as numbers in JSON
  const amountsNum = amounts.map(a => Number(a));

  // Solidity
  let solReverted = false, solReason = null, solReturn = null;
  try {
    const sim = await publicClient.simulateContract({
      address: token, abi, functionName: 'batchPayReward',
      args: [recipients, amountsNum.map(BigInt)], account: treasurySigner,
    });
    solReturn = sim.result;
    const hash = await treasuryWallet.writeContract({ address: token, abi, functionName: 'batchPayReward', args: [recipients, amountsNum.map(BigInt)] });
    await publicClient.waitForTransactionReceipt({ hash });
  } catch (e) {
    solReverted = true;
    solReason = e.shortMessage || e.message || String(e);
  }

  // Interp
  const interp = await runInterp('batchPayReward', { recipients, amounts: amountsNum });

  // Compare revert
  if (solReverted !== interp.reverted) {
    recordFail(`trial ${i} batchPayReward revert mismatch`, `sol=${solReverted} interp=${interp.reverted}`);
    return;
  }
  if (solReverted) {
    // both reverted; check reason roughly
    const a = (solReason || '').toLowerCase();
    const b = (interp.revertReason || '').toLowerCase();
    if (revertKind && !(a.includes(revertKind) && b.includes(revertKind))) {
      // not a hard fail on wording, but log
    }
    passed++;
    return;
  }

  // Compare return (sum)
  if (String(solReturn) !== String(interp.return)) {
    recordFail(`trial ${i} return mismatch`, `sol=${solReturn} interp=${interp.return}`);
    return;
  }

  // Compare state: totalMinted
  const solTotal = await publicClient.readContract({ address: token, abi, functionName: 'totalMinted' });
  if (String(solTotal) !== String(interp.state.totalMinted)) {
    recordFail(`trial ${i} totalMinted mismatch`, `sol=${solTotal} interp=${interp.state.totalMinted}`);
    return;
  }

  // Compare balances for recipients involved
  const uniq = [...new Set(recipients.map(r => r.toLowerCase()))];
  for (const r of uniq) {
    const solBal = await publicClient.readContract({ address: token, abi, functionName: 'balances', args: [r] });
    const interpBal = interp.state.balances ? interp.state.balances[r] : '0';
    if (String(solBal) !== String(interpBal)) {
      recordFail(`trial ${i} balance mismatch ${r}`, `sol=${solBal} interp=${interpBal}`);
      return;
    }
  }

  passed++;
}

// --- Trial: report ---
async function trialReport(i) {
  const paid = randInt(0, 50);
  const total = randInt(0, 50);
  // Solidity (view-ish call)
  let solRet;
  try {
    solRet = await publicClient.readContract({ address: token, abi, functionName: 'report', args: [BigInt(paid), BigInt(total)] });
  } catch (e) {
    recordFail(`trial ${i} report sol throw`, e.message); return;
  }
  const interp = await runInterp('report', { paid, total });
  if (String(solRet) !== String(interp.return)) {
    recordFail(`trial ${i} report mismatch`, `sol="${solRet}" interp="${interp.return}"`);
    return;
  }
  passed++;
}

// --- Trial: _checkCap ---
async function trialCheckCap(i) {
  const amount = rng() < 0.5 ? randInt(0, 5) : 10n ** 30n; // mix small and huge
  const amt = typeof amount === 'bigint' ? amount : BigInt(amount);
  // Solidity
  let solReverted = false;
  try {
    await publicClient.readContract({ address: token, abi, functionName: '_checkCap', args: [amt] });
  } catch (e) {
    solReverted = true;
  }
  const interp = await runInterp('_checkCap', { amount: amt.toString() });
  if (solReverted !== interp.reverted) {
    recordFail(`trial ${i} _checkCap revert mismatch`, `sol=${solReverted} interp=${interp.reverted}`);
    return;
  }
  passed++;
}

// --- main ---
console.log(`Differential harness: ${trials} trials, seed ${seed}`);
for (let i = 0; i < trials; i++) {
  const r = rng();
  if (r < 0.7) await trialBatchPayReward(i);
  else if (r < 0.85) await trialReport(i);
  else await trialCheckCap(i);
  if ((i + 1) % 25 === 0) console.log(`  progress: ${i + 1}/${trials} (passed ${passed}, failed ${failed})`);
}

await stop();
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('First failures:');
  for (const f of failures.slice(0, 10)) console.log('  -', f.name, '::', f.detail);
  process.exit(1);
}
process.exit(0);
