#!/usr/bin/env node
// Regression tests for audit.mjs on a throwaway chain. The fee wallet is set to
// a recipient on purpose: its balance is that recipient's net reward plus every
// fee, and a correct distribution must still audit clean. A 1-wei mint to an
// address outside the set must then fail the totalSupply check.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, defineChain, http, parseUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { chainAccount, startChain } from '../../test/local-chain.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const artifact = JSON.parse(readFileSync(join(root, 'build', 'LoverRiver.json'), 'utf8'));
const token = JSON.parse(readFileSync(join(root, 'token.json'), 'utf8'));
const walletArg = 'wallets/audit-test-tmp';
const walletDir = join(root, walletArg);

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log(`PASS  ${name}`);
  } else {
    failed += 1;
    console.error(`FAIL  ${name}${detail ? `: ${detail}` : ''}`);
  }
}

const port = await new Promise((done) => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => done(port));
  });
});
const { url, stop } = await startChain({ port, network: 'bscTestnet', chainId: 97, label: 'audit test chain' });
const chain = defineChain({
  id: 97,
  name: 'local bsc testnet',
  nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
  rpcUrls: { default: { http: [url] } },
});
const owner = privateKeyToAccount(chainAccount(0).key);
const feeRecipient = chainAccount(1).address;
const holder = chainAccount(2).address;
const outside = chainAccount(3).address;
const publicClient = createPublicClient({ chain, transport: http(url) });
const wallet = createWalletClient({ account: owner, chain, transport: http(url) });

const deployed = await publicClient.waitForTransactionReceipt({
  hash: await wallet.deployContract({
    abi: artifact.abi, bytecode: artifact.bytecode, args: [owner.address, 0n],
  }),
});
const tokenAddress = deployed.contractAddress;
await publicClient.waitForTransactionReceipt({
  hash: await wallet.writeContract({
    address: tokenAddress, abi: artifact.abi, functionName: 'setFeeWallet', args: [feeRecipient],
  }),
});
await publicClient.waitForTransactionReceipt({
  hash: await wallet.writeContract({
    address: tokenAddress,
    abi: artifact.abi,
    functionName: 'batchPayReward',
    args: [
      [feeRecipient, holder],
      [parseUnits(token.allocation.adminAmount, token.decimals), parseUnits(token.allocation.holderAmount, token.decimals)],
    ],
  }),
});

mkdirSync(walletDir, { recursive: true });
writeFileSync(join(walletDir, 'admins.csv'), `index,address\n0,${feeRecipient}\n`);
writeFileSync(join(walletDir, 'holders.csv'), `index,address\n0,${holder}\n`);

function audit() {
  return new Promise((done, fail) => {
    const child = spawn(
      process.execPath,
      [
        'scripts/audit.mjs',
        '--chain', 'bsc-testnet',
        '--token', tokenAddress,
        '--wallets', walletArg,
        '--treasury', owner.address,
        '--batch', '10',
      ],
      { cwd: root, env: { ...process.env, BSC_RPC_URL: url } },
    );
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', fail);
    child.on('exit', (code) => done({ code, output }));
  });
}

const clean = await audit();
check('audit: fee wallet that is also a recipient passes', clean.code === 0, clean.output);

await publicClient.waitForTransactionReceipt({
  hash: await wallet.writeContract({
    address: tokenAddress, abi: artifact.abi, functionName: 'mint', args: [outside, 1n],
  }),
});
const dirty = await audit();
check(
  'audit: an extra 1-wei mint fails the supply check',
  dirty.code === 1 && dirty.output.includes('totalSupply is'),
  dirty.output,
);

rmSync(walletDir, { recursive: true, force: true });
stop();

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
