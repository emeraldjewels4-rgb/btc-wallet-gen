#!/usr/bin/env node
// On-chain tests for the LoverRiver contract: mint, transfer, batchTransfer
// atomicity, and zero-address / length-mismatch rejection. Runs against a
// throwaway ganache chain in this process, so no faucet, funded key or network
// is needed. Exits 0 on pass, 1 on the first failure.
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, defineChain, http, isAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

EventEmitter.defaultMaxListeners = 64;
const { warn } = console;
console.warn = () => {};
const { default: ganache } = await import('ganache');
console.warn = warn;

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const artifactPath = join(root, 'build', 'LoverRiver.json');
if (!existsSync(artifactPath)) {
  execFileSync(process.execPath, [join(root, 'scripts', 'build.mjs')], { cwd: root, stdio: 'inherit' });
}
const artifact = JSON.parse(readFileSync(artifactPath, 'utf8'));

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
async function expectRevert(label, fn) {
  try {
    await fn();
    check(label, false, 'expected revert, got success');
    return false;
  } catch (error) {
    check(label, true);
    return true;
  }
}

// Spin up a local chain.
const port = await new Promise((done) => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => done(port));
  });
});
const server = ganache.server({
  chain: { chainId: 97, hardfork: 'shanghai' },
  wallet: { totalAccounts: 4 },
  miner: { blockGasLimit: 30_000_000 },
  logging: { quiet: true },
});
await server.listen(port, '127.0.0.1');

const chain = defineChain({
  id: 97,
  name: 'local',
  nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
  rpcUrls: { default: { http: [`http://127.0.0.1:${port}`] } },
});
const accounts = Object.entries(server.provider.getInitialAccounts());
const [treasuryEntry, aliceEntry, bobEntry, carolEntry] = accounts;
const treasury = treasuryEntry[0];
const treasuryKey = treasuryEntry[1].secretKey;
const alice = aliceEntry[0];
const bob = bobEntry[0];
const carol = carolEntry[0];
const signer = privateKeyToAccount(treasuryKey);
const transport = http(`http://127.0.0.1:${port}`);
const publicClient = createPublicClient({ chain, transport });
const walletClient = createWalletClient({ account: signer, chain, transport });

// Deploy.
const TOTAL_SUPPLY = 69_999_999_991n * 10n ** 18n;
const deployHash = await walletClient.deployContract({
  abi: artifact.abi,
  bytecode: artifact.bytecode,
  args: [treasury],
});
const deployReceipt = await publicClient.waitForTransactionReceipt({ hash: deployHash });
const token = deployReceipt.contractAddress;
if (!token || !isAddress(token)) {
  console.error('deploy failed');
  process.exit(1);
}

// 1. Mint: supply and treasury balance.
const supply = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'totalSupply' });
check('mint: totalSupply equals TOTAL_SUPPLY', supply === TOTAL_SUPPLY, `${supply} !== ${TOTAL_SUPPLY}`);
const treasuryBal = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [treasury] });
check('mint: treasury holds entire supply', treasuryBal === TOTAL_SUPPLY);
const name = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'name' });
const symbol = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'symbol' });
const decimals = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'decimals' });
check('mint: name/symbol/decimals', name === 'loveriver' && symbol === 'LOVER' && decimals === 18);

// Constructor rejects zero treasury.
await expectRevert('constructor rejects zero treasury', async () => walletClient.deployContract({
  abi: artifact.abi, bytecode: artifact.bytecode, args: ['0x0000000000000000000000000000000000000000'],
}));

// 2. transfer moves tokens.
const amount = 1_000n * 10n ** 18n;
const txHash = await walletClient.writeContract({
  address: token, abi: artifact.abi, functionName: 'transfer', args: [alice, amount],
});
const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
check('transfer: receipt success', receipt.status === 'success');
const aliceBal = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
const treasuryAfter = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [treasury] });
check('transfer: recipient balance', aliceBal === amount);
check('transfer: sender balance decreased', treasuryAfter === TOTAL_SUPPLY - amount);

// transfer to zero address reverts.
await expectRevert('transfer to zero address reverts', async () => walletClient.writeContract({
  address: token, abi: artifact.abi, functionName: 'transfer', args: ['0x0000000000000000000000000000000000000000', amount],
}));

// 3. batchTransfer pays multiple recipients atomically.
const bAmount = 500n * 10n ** 18n;
const batchHash = await walletClient.writeContract({
  address: token, abi: artifact.abi, functionName: 'batchTransfer',
  args: [[bob, carol], [bAmount, bAmount]],
});
const batchReceipt = await publicClient.waitForTransactionReceipt({ hash: batchHash });
check('batchTransfer: receipt success', batchReceipt.status === 'success');
const bobBal = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
const carolBal = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [carol] });
check('batchTransfer: both recipients paid', bobBal === bAmount && carolBal === bAmount);

// 4. batchTransfer atomicity: a zero recipient reverts the whole batch and pays nobody.
const beforeBob = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
const beforeCarol = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [carol] });
await expectRevert('batchTransfer with zero recipient reverts', async () => walletClient.writeContract({
  address: token, abi: artifact.abi, functionName: 'batchTransfer',
  args: [[bob, '0x0000000000000000000000000000000000000000'], [bAmount, bAmount]],
}));
const afterBob = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
const afterCarol = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [carol] });
check('batchTransfer atomicity: no recipient paid on revert', afterBob === beforeBob && afterCarol === beforeCarol);

// 5. length mismatch reverts.
await expectRevert('batchTransfer length mismatch reverts', async () => walletClient.writeContract({
  address: token, abi: artifact.abi, functionName: 'batchTransfer',
  args: [[bob, carol], [bAmount]],
}));

server.close();

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
process.exit(0);
