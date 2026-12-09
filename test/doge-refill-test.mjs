#!/usr/bin/env node
// The live path must stay blocked until UTXO selection and signing exist.
// Run: node test/doge-refill-test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from 'tiny-secp256k1';
import { ECPairFactory } from 'ecpair';

const ECPair = ECPairFactory(ecc);
const NETWORKS = {
  mainnet: { messagePrefix: '\x19Dogecoin Signed Message:\n', bech32: 'doge', bip32: { public: 0x02facafd, private: 0x02fac398 }, pubKeyHash: 0x1e, scriptHash: 0x16, wif: 0x9e },
  testnet: { messagePrefix: '\x19Dogecoin Signed Message:\n', bech32: 'doge', bip32: { public: 0x02facafd, private: 0x02fac398 }, pubKeyHash: 0x71, scriptHash: 0xc4, wif: 0xf1 },
};
const script = resolve('doge-refill.mjs');

function addresses(network) {
  const address = (seed) => bitcoin.payments.p2pkh({
    pubkey: ECPair.fromPrivateKey(Buffer.alloc(32, seed), { network }).publicKey,
    network,
  }).address;
  return { treasury: address(1), target: address(2) };
}

async function startRpc() {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x0' }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => server.close(done)),
  };
}

async function run(args, env) {
  const child = spawn(process.execPath, [script, ...args], {
    env: { ...process.env, DOGEC_NOTIFIER: '', ...env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const status = await new Promise((done) => child.on('exit', done));
  return { status, stdout, stderr };
}

// The guard must win before address parsing or any RPC call.
const guard = spawnSync(process.execPath, [script, '--live', '--to', 'DTestAddress', '--amount', '1'], {
  encoding: 'utf8',
  env: { ...process.env, TATUM_DOGE_RPC_URL: 'http://127.0.0.1:1' },
});
assert.equal(guard.status, 3, guard.stderr);
assert.match(guard.stderr, /--live is disabled/);
assert.match(guard.stderr, /UTXO selection and signing are not implemented, and the Tatum JSON-RPC gateway has no address-level UTXO listing/);

// Testnet addresses and an exact 8-decimal amount must pass validation.
{
  const coin = addresses(NETWORKS.testnet);
  const rpc = await startRpc();
  const result = await run(
    ['--network', 'testnet', '--to', coin.target, '--amount', '1.00000000'],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DOGE_RPC_URL: rpc.url, DOGEC_NETWORK: 'testnet' },
  );
  await rpc.close();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /holds 0\.00000000 DOGE, threshold 0\.00000000 DOGE/);
}

// The plan must show the real audit total and count a txid only once.
{
  const dir = mkdtempSync(join(tmpdir(), 'doge-refill-plan-test-'));
  const audit = join(dir, 'audit.jsonl');
  const coin = addresses(NETWORKS.mainnet);
  const entry = {
    chain: 'dogecoin',
    network: 'mainnet',
    txid: 'tx-already-sent',
    amountSats: '100000000',
  };
  writeFileSync(audit, [
    { ...entry, status: 'submitted' },
    { ...entry, status: 'confirmed' },
  ].map(JSON.stringify).join('\n') + '\n');
  const rpc = await startRpc();
  const result = await run(
    ['--network', 'mainnet', '--to', coin.target, '--amount', '1', '--threshold', '2', '--max-per-refill', '2', '--total-budget', '2.5', '--audit', audit],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DOGE_RPC_URL: rpc.url, DOGEC_NETWORK: 'mainnet' },
  );
  await rpc.close();
  rmSync(dir, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /DRY RUN - nothing signed or broadcast\. Plan:/);
  assert.match(result.stdout, /send\s+1\.00000000 DOGE -> D\w+ on mainnet/);
  assert.match(result.stdout, /caps\s+per-refill 2\.00000000 DOGE, budget 2\.50000000 DOGE/);
  assert.match(result.stdout, /ledger\s+1\.00000000 DOGE already sent on mainnet/);
  assert.match(result.stdout, /remaining 0\.50000000 DOGE of budget after this refill/);
  assert.doesNotMatch(result.stdout, /0\.01000000/);
}

// A truncated audit log must not lower the budget total.
{
  const dir = mkdtempSync(join(tmpdir(), 'doge-refill-truncated-test-'));
  const audit = join(dir, 'audit.jsonl');
  const coin = addresses(NETWORKS.mainnet);
  const args = ['--network', 'mainnet', '--to', coin.target, '--amount', '1', '--threshold', '2', '--total-budget', '2.5', '--audit', audit];
  const env = { DOGEC_TREASURY_ADDRESS: coin.treasury, DOGEC_NETWORK: 'mainnet' };
  writeFileSync(audit, JSON.stringify({
    chain: 'dogecoin',
    network: 'mainnet',
    txid: 'tx-already-sent',
    amountSats: '100000000',
    status: 'submitted',
  }) + '\n');
  const firstRpc = await startRpc();
  const first = await run(args, { ...env, TATUM_DOGE_RPC_URL: firstRpc.url });
  await firstRpc.close();
  assert.equal(first.status, 0, first.stderr);

  writeFileSync(audit, '');
  const secondRpc = await startRpc();
  const second = await run(args, { ...env, TATUM_DOGE_RPC_URL: secondRpc.url });
  await secondRpc.close();
  rmSync(dir, { recursive: true, force: true });
  assert.equal(second.status, 3, second.stderr);
  assert.match(second.stdout, /REFUSING: .*budget anchor/);
  assert.match(second.stdout, /does not hand the budget back/);
}

// A missing audit file must be shown as unknown, not as zero spent.
{
  const dir = mkdtempSync(join(tmpdir(), 'doge-refill-missing-test-'));
  const audit = join(dir, 'missing.jsonl');
  const coin = addresses(NETWORKS.mainnet);
  const rpc = await startRpc();
  const result = await run(
    ['--network', 'mainnet', '--to', coin.target, '--amount', '1', '--threshold', '2', '--audit', audit],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DOGE_RPC_URL: rpc.url, DOGEC_NETWORK: 'mainnet' },
  );
  await rpc.close();
  rmSync(dir, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ledger\s+unknown - the audit file was not found/);
  assert.doesNotMatch(result.stdout, /0\.00000000 DOGE already sent/);
}

// A budget check must refuse when an audit line cannot be read.
{
  const dir = mkdtempSync(join(tmpdir(), 'doge-refill-bad-audit-test-'));
  const audit = join(dir, 'audit.jsonl');
  const coin = addresses(NETWORKS.mainnet);
  writeFileSync(audit, '{"chain":"dogecoin","network":"mainnet","txid":"bad","status":"submitted"}\n');
  const rpc = await startRpc();
  const result = await run(
    ['--network', 'mainnet', '--to', coin.target, '--amount', '1', '--threshold', '2', '--total-budget', '2', '--audit', audit],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DOGE_RPC_URL: rpc.url, DOGEC_NETWORK: 'mainnet' },
  );
  await rpc.close();
  rmSync(dir, { recursive: true, force: true });
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stdout, /REFUSING: cannot verify the mainnet budget/);
  assert.match(result.stdout, /unreadable line/);
  assert.doesNotMatch(result.stdout, /nothing signed or broadcast/);
}

// A refill above --max-per-refill must be refused.
{
  const coin = addresses(NETWORKS.mainnet);
  const rpc = await startRpc();
  const result = await run(
    ['--network', 'mainnet', '--to', coin.target, '--amount', '1', '--threshold', '2', '--max-per-refill', '0.5'],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DOGE_RPC_URL: rpc.url, DOGEC_NETWORK: 'mainnet' },
  );
  await rpc.close();
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stdout, /REFUSING: .*per-refill cap/);
}

// A refill that exceeds the remaining budget must be refused.
{
  const dir = mkdtempSync(join(tmpdir(), 'doge-refill-test-'));
  const audit = join(dir, 'audit.jsonl');
  const coin = addresses(NETWORKS.mainnet);
  writeFileSync(audit, JSON.stringify({
    chain: 'dogecoin',
    network: 'mainnet',
    txid: 'tx-already-sent',
    amountSats: '100000000',
    status: 'submitted',
  }) + '\n');
  const rpc = await startRpc();
  const result = await run(
    ['--network', 'mainnet', '--to', coin.target, '--amount', '1', '--threshold', '2', '--total-budget', '1.5', '--audit', audit],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DOGE_RPC_URL: rpc.url, DOGEC_NETWORK: 'mainnet' },
  );
  await rpc.close();
  rmSync(dir, { recursive: true, force: true });
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stdout, /REFUSING: .*budget on mainnet is spent/);
}

console.log('doge-refill tests ok');
