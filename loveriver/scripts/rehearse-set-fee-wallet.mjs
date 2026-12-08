#!/usr/bin/env node
// End-to-end rehearsal for set-fee-wallet.mjs on a throwaway local chain.
//
// Exercises the real signing and broadcast path against a deployed LOVER token
// on a simulated BSC testnet, with no faucet, real key or gas. Covers the dry
// run, the live change, the event verification, the idempotent re-run and the
// rejection paths, so RPC/nonce/event-parsing issues surface here instead of on
// a paid --live run.
//
// Run: npm run rehearse:set-fee-wallet
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chainAccount, startChain } from '../../test/local-chain.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const keep = process.argv.includes('--keep');
const deploymentsDir = join(root, 'deployments');
const deploymentFile = join(deploymentsDir, '97.json');
const shown = (p) => p.slice(root.length + 1);

function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.on('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

const saved = {
  deployment: existsSync(deploymentFile) ? readFileSync(deploymentFile, 'utf8') : undefined,
  deploymentsDir: existsSync(deploymentsDir),
};
let chain;
let failures = 0;
const outputs = [];

function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  PASS  ${label}`);
    return;
  }
  failures += 1;
  console.log(`  FAIL  ${label}${detail ? ` -> ${detail}` : ''}`);
}

function runScript(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    child.on('close', (code) => {
      outputs.push(out);
      resolve({ code, out });
    });
  });
}

function cleanup() {
  if (chain) {
    try { chain.stop(); } catch { /* already stopped */ }
  }
  if (keep) {
    console.log(`\nkept ${shown(deploymentFile)} for inspection`);
    return;
  }
  if (saved.deployment === undefined) rmSync(deploymentFile, { force: true });
  else writeFileSync(deploymentFile, saved.deployment);
  if (!saved.deploymentsDir && existsSync(deploymentsDir) && readdirSync(deploymentsDir).length === 0) {
    rmdirSync(deploymentsDir);
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.error(`\nrehearsal interrupted (${signal})`);
    cleanup();
    process.exit(130);
  });
}

try {
  rmSync(deploymentsDir, { recursive: true, force: true });
  mkdirSync(deploymentsDir, { recursive: true });

  const port = await freePort();
  const { url, stop } = await startChain({ port, network: 'bscTestnet', chainId: 97, label: 'set-fee-wallet rehearsal chain' });
  chain = { stop, url };

  const ownerAcct = chainAccount(0);
  const newWalletAcct = chainAccount(1);
  const strangerAcct = chainAccount(2);
  const env = {
    ...process.env,
    BSC_RPC_URL: url,
    TREASURY_PRIVATE_KEY: ownerAcct.key,
  };
  delete env.DEPLOYER_PRIVATE_KEY;

  console.log(`rehearsal  local chain on 127.0.0.1:${port} (chain id 97)`);
  console.log(`owner      ${ownerAcct.address} (throwaway)`);
  console.log(`new wallet ${newWalletAcct.address}`);
  console.log(`stranger   ${strangerAcct.address}\n`);

  // Deploy the token so set-fee-wallet has something to talk to.
  await new Promise((done, fail) => {
    const child = spawn(process.execPath, ['scripts/deploy.mjs', '--chain', 'bsc-testnet', '--live'], { cwd: root, env, stdio: 'inherit' });
    child.on('error', fail);
    child.on('exit', (code) => { if (code === 0) done(); else fail(new Error(`deploy failed (exit ${code})`)); });
  });
  const tokenAddress = JSON.parse(readFileSync(deploymentFile, 'utf8')).address;
  console.log(`token      ${tokenAddress}\n`);

  // 1. Dry run: nothing signed or sent.
  let run = await runScript(['scripts/set-fee-wallet.mjs', '--chain', 'bsc-testnet', '--new-wallet', newWalletAcct.address], env);
  check('dry run exits 0', run.code === 0, `exit ${run.code}: ${run.out.trim()}`);
  check('dry run says nothing signed', /dry run: nothing signed or sent/.test(run.out), run.out.trim());

  // 2. Rejection: zero address.
  run = await runScript(['scripts/set-fee-wallet.mjs', '--chain', 'bsc-testnet', '--new-wallet', '0x0000000000000000000000000000000000000000', '--live'], env);
  check('zero wallet rejected (exit 1)', run.code === 1, `exit ${run.code}`);
  check('zero wallet error named', /fee wallet cannot be the zero address/.test(run.out), run.out.trim());

  // 3. Rejection: token address as fee wallet.
  run = await runScript(['scripts/set-fee-wallet.mjs', '--chain', 'bsc-testnet', '--new-wallet', tokenAddress, '--live'], env);
  check('token-as-wallet rejected (exit 1)', run.code === 1, `exit ${run.code}`);
  check('token-as-wallet error named', /fee wallet cannot be the token contract address/.test(run.out), run.out.trim());

  // 4. Live change by the owner.
  run = await runScript(['scripts/set-fee-wallet.mjs', '--chain', 'bsc-testnet', '--new-wallet', newWalletAcct.address, '--live'], env);
  check('live change exits 0', run.code === 0, `exit ${run.code}: ${run.out.trim()}`);
  check('live change reports updated', /updated   fee wallet is now/.test(run.out), run.out.trim());
  check('live change event verified', /event     FeeWalletUpdated/.test(run.out), run.out.trim());

  // 5. Idempotent re-run: already set.
  run = await runScript(['scripts/set-fee-wallet.mjs', '--chain', 'bsc-testnet', '--new-wallet', newWalletAcct.address, '--live'], env);
  check('idempotent re-run exits 0', run.code === 0, `exit ${run.code}: ${run.out.trim()}`);
  check('idempotent re-run says nothing to do', /already set to the requested address/.test(run.out), run.out.trim());

  // 6. Non-owner signer refused before sending.
  const strangerEnv = { ...env, TREASURY_PRIVATE_KEY: strangerAcct.key };
  run = await runScript(['scripts/set-fee-wallet.mjs', '--chain', 'bsc-testnet', '--new-wallet', newWalletAcct.address, '--live'], strangerEnv);
  check('non-owner refused (exit 1)', run.code === 1, `exit ${run.code}: ${run.out.trim()}`);
  check('non-owner refusal named', /is not the owner/.test(run.out), run.out.trim());

  // 7. Restore original fee wallet (deployer default) is not required; leave as new wallet.
  console.log(`\nfinal fee wallet ${newWalletAcct.address}`);

  if (failures > 0) {
    console.error(`\nREHEARSAL FAILED: ${failures} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('\nSET-FEE-WALLET REHEARSAL PASSED');
  }
} catch (error) {
  failures += 1;
  console.error(`\nrehearsal failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  cleanup();
}
