#!/usr/bin/env node
// Changes the LOVER fee wallet on-chain. Dry run unless --live, matching the
// repo's rule that nothing is signed or broadcast without an explicit flag.
import { createPublicClient, createWalletClient, formatEther, http, isAddress, parseEventLogs } from 'viem';
import { bsc, bscTestnet } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { flag, loadEnv } from './env.mjs';
import { FEE_DENOMINATOR, DEFAULT_FEE_NUMERATOR as FEE_NUMERATOR } from './fee.mjs';
import { loadPrivateKey } from './treasury.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
loadEnv(root);

const chains = { bsc, 'bsc-testnet': bscTestnet };
const chainName = flag('chain', 'bsc');
const chain = chains[chainName];
if (!chain) {
  console.error('--chain must be bsc or bsc-testnet');
  process.exit(1);
}

const newWallet = flag('new-wallet') ?? flag('newWallet');
if (!newWallet) {
  console.error('missing --new-wallet 0x... (the address that should receive fees)');
  process.exit(1);
}
if (!isAddress(newWallet)) {
  console.error(`--new-wallet ${newWallet} is not a valid address`);
  process.exit(1);
}
const newWalletLower = newWallet.toLowerCase();
if (newWalletLower === '0x0000000000000000000000000000000000000000') {
  console.error('fee wallet cannot be the zero address');
  process.exit(1);
}

const live = process.argv.includes('--live');

// Resolve the token address: explicit flag, then a deployment record, then env.
let tokenAddress = flag('token');
if (!tokenAddress) {
  const recordPath = join(root, 'deployments', `${chain.id}.json`);
  if (existsSync(recordPath)) {
    try {
      tokenAddress = JSON.parse(readFileSync(recordPath, 'utf8')).address;
    } catch {
      tokenAddress = undefined;
    }
  }
}
if (!tokenAddress) tokenAddress = process.env.TOKEN_ADDRESS ?? process.env.LOVER_ADDRESS;
if (!tokenAddress || !isAddress(tokenAddress)) {
  console.error('no token address: pass --token 0x..., set TOKEN_ADDRESS/LOVER_ADDRESS, or deploy first');
  process.exit(1);
}
const tokenAddressLower = tokenAddress.toLowerCase();
if (newWalletLower === tokenAddressLower) {
  console.error('fee wallet cannot be the token contract address');
  process.exit(1);
}

let privateKey;
try {
  privateKey = await loadPrivateKey(root, process.env.TREASURY_PRIVATE_KEY ?? process.env.DEPLOYER_PRIVATE_KEY);
} catch (error) {
  console.error(`treasury key: ${error.message}`);
  process.exit(1);
}
if (!privateKey && live) {
  console.error('set TREASURY_PRIVATE_KEY (or DEPLOYER_PRIVATE_KEY) in loveriver/.env, or run: npm run keystore -- encrypt-treasury');
  process.exit(1);
}

const account = privateKey ? privateKeyToAccount(privateKey) : undefined;
const transport = http(process.env.BSC_RPC_URL || undefined);
const publicClient = createPublicClient({ chain, transport });
const walletClient = createWalletClient({ account, chain, transport });

const artifact = JSON.parse(readFileSync(join(root, 'build', 'LoverRiver.json'), 'utf8'));

let onChainFeeNumerator = FEE_NUMERATOR;
try {
  onChainFeeNumerator = BigInt(await publicClient.readContract({ address: tokenAddress, abi: artifact.abi, functionName: 'FEE_NUMERATOR' }));
} catch {
  // fall back to the default rate if the chain is unreachable
}

console.log(`token     ${tokenAddress}`);
console.log(`chain     ${chain.name} (${chain.id})`);
console.log(`signer    ${account ? account.address : '(set TREASURY_PRIVATE_KEY to send)'}`);
console.log(`fee       ${onChainFeeNumerator}/${FEE_DENOMINATOR} (${(Number(onChainFeeNumerator) / Number(FEE_DENOMINATOR) * 100).toFixed(4)} bps, read from chain)`);
console.log(`new wallet ${newWallet}`);

if (!live) {
  console.log('\ndry run: nothing signed or sent. add --live to change the fee wallet.');
  process.exit(0);
}

if (!account) {
  console.error('set TREASURY_PRIVATE_KEY (or DEPLOYER_PRIVATE_KEY) in loveriver/.env, or run: npm run keystore -- encrypt-treasury');
  process.exit(1);
}

const chainId = await publicClient.getChainId();
if (chainId !== chain.id) {
  console.error(`RPC reports chain ${chainId}, expected ${chain.id}; refusing to sign`);
  process.exit(1);
}

const owner = await publicClient.readContract({ address: tokenAddress, abi: artifact.abi, functionName: 'owner' });
if (owner.toLowerCase() !== account.address.toLowerCase()) {
  console.error(`signer ${account.address} is not the owner (${owner}); refusing to send`);
  process.exit(1);
}

const currentFeeWallet = await publicClient.readContract({ address: tokenAddress, abi: artifact.abi, functionName: 'feeWallet' });
console.log(`current   ${currentFeeWallet}`);
if (currentFeeWallet.toLowerCase() === newWalletLower) {
  console.log('fee wallet already set to the requested address; nothing to do.');
  process.exit(0);
}

const balance = await publicClient.getBalance({ address: account.address });
console.log(`balance   ${formatEther(balance)} BNB`);
if (balance === 0n) {
  console.error('signer has no BNB to pay for gas');
  process.exit(1);
}

const hash = await walletClient.writeContract({
  address: tokenAddress,
  abi: artifact.abi,
  functionName: 'setFeeWallet',
  args: [newWallet],
  account,
  chain,
});
console.log(`sent      ${hash}`);
const receipt = await publicClient.waitForTransactionReceipt({ hash });
if (receipt.status !== 'success') {
  console.error(`setFeeWallet failed (status ${receipt.status})`);
  process.exit(1);
}

const after = await publicClient.readContract({ address: tokenAddress, abi: artifact.abi, functionName: 'feeWallet' });
if (after.toLowerCase() !== newWalletLower) {
  console.error(`readback mismatch: expected ${newWallet}, got ${after}`);
  process.exit(1);
}
const feeEvents = parseEventLogs({ abi: artifact.abi, eventName: 'FeeWalletUpdated', logs: receipt.logs });
if (feeEvents.length !== 1) {
  console.error(`expected 1 FeeWalletUpdated event, got ${feeEvents.length}`);
  process.exit(1);
}
if (feeEvents[0].args.newWallet.toLowerCase() !== newWalletLower) {
  console.error(`event newWallet mismatch: ${feeEvents[0].args.newWallet}`);
  process.exit(1);
}
console.log(`event     FeeWalletUpdated(${feeEvents[0].args.previousWallet} -> ${feeEvents[0].args.newWallet})`);
console.log(`updated   fee wallet is now ${after}`);
console.log(`tx        ${hash}`);
if (chain.blockExplorers) {
  console.log(`explorer  ${chain.blockExplorers.default.url}/tx/${hash}`);
}
