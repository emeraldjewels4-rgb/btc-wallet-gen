#!/usr/bin/env node
// Measures gas for a 500-recipient batchPayReward (mint) and batchTransfer on a
// throwaway local chain, so the RUNBOOK funding figures reflect the actual mint-
// on-demand path rather than the old fixed-supply batchTransfer numbers.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, defineChain, http } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { chainAccount, startChain } from '../../test/local-chain.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const artifactPath = join(root, 'build', 'LoverRiver.json');
if (!existsSync(artifactPath)) {
  execFileSync(process.execPath, [join(root, 'scripts', 'build.mjs')], { cwd: root, stdio: 'inherit' });
}
const artifact = JSON.parse(readFileSync(artifactPath, 'utf8'));

const port = await new Promise((done) => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => done(port));
  });
});
const { url, stop } = await startChain({ port, network: 'local', chainId: 31337, label: 'gas measure chain' });

const chain = defineChain({
  id: 31337,
  name: 'local',
  nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [url] } },
});
const treasuryAcct = chainAccount(0);
const treasury = treasuryAcct.address;
const signer = privateKeyToAccount(treasuryAcct.key);
const transport = http(url);
const publicClient = createPublicClient({ chain, transport });
const walletClient = createWalletClient({ account: signer, chain, transport });

// Deploy (uncapped).
const deployHash = await walletClient.deployContract({
  abi: artifact.abi, bytecode: artifact.bytecode, args: [treasury, 0n],
});
const deployReceipt = await publicClient.waitForTransactionReceipt({ hash: deployHash });
const token = deployReceipt.contractAddress;
console.log(`deploy gas: ${deployReceipt.gasUsed}`);

// The real run starts with five fresh admin recipients at 1,401,998 each.
const adminAmount = 1_401_998n * 10n ** 18n;
const adminRecipients = [];
const adminAmounts = [];
for (let i = 0; i < 5; i++) {
  const pk = generatePrivateKey();
  const acct = privateKeyToAccount(pk);
  adminRecipients.push(acct.address);
  adminAmounts.push(adminAmount);
}
const adminHash = await walletClient.writeContract({
  address: token, abi: artifact.abi, functionName: 'batchPayReward',
  args: [adminRecipients, adminAmounts],
});
const adminReceipt = await publicClient.waitForTransactionReceipt({ hash: adminHash });
console.log(`first batchPayReward 5 admins: gasUsed=${adminReceipt.gasUsed}`);

// Build 500 recipients.
const N = 500;
const recipients = [];
const amounts = [];
const per = 6_999_999n * 10n ** 18n; // the real holder allocation
for (let i = 0; i < N; i++) {
  const pk = generatePrivateKey();
  const acct = privateKeyToAccount(pk);
  recipients.push(acct.address);
  amounts.push(per);
}

// batchPayReward (mint).
const mintHash = await walletClient.writeContract({
  address: token, abi: artifact.abi, functionName: 'batchPayReward',
  args: [recipients, amounts],
});
const mintReceipt = await publicClient.waitForTransactionReceipt({ hash: mintHash });
console.log(`batchPayReward ${N} recipients: gasUsed=${mintReceipt.gasUsed}  per-recipient=${(Number(mintReceipt.gasUsed) / N).toFixed(0)}`);

// Now fund treasury for a transfer batch: mint 500*per to treasury, then batchTransfer.
const fundHash = await walletClient.writeContract({
  address: token, abi: artifact.abi, functionName: 'mint',
  args: [treasury, BigInt(N) * per],
});
await publicClient.waitForTransactionReceipt({ hash: fundHash });

const transferRecipients = [];
const transferAmounts = [];
for (let i = 0; i < N; i++) {
  const pk = generatePrivateKey();
  const acct = privateKeyToAccount(pk);
  transferRecipients.push(acct.address);
  transferAmounts.push(per);
}
const transferHash = await walletClient.writeContract({
  address: token, abi: artifact.abi, functionName: 'batchTransfer',
  args: [transferRecipients, transferAmounts],
});
const transferReceipt = await publicClient.waitForTransactionReceipt({ hash: transferHash });
console.log(`batchTransfer ${N} recipients: gasUsed=${transferReceipt.gasUsed}  per-recipient=${(Number(transferReceipt.gasUsed) / N).toFixed(0)}`);

await stop();
process.exit(0);
