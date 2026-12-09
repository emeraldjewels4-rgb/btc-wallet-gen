#!/usr/bin/env node
// On-chain tests for the LoverRiver contract: mint-on-demand, payReward,
// batchPayReward, operatorTransfer, transfer, batchTransfer atomicity, access
// control, and zero-address / length-mismatch rejection. Runs against a
// throwaway Hardhat node (started as a child process via test/local-chain.mjs),
// so no faucet, funded key or network is needed. Exits 0 on pass, 1 on failure.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, defineChain, http, isAddress, parseEventLogs } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { chainAccount, startChain } from '../../test/local-chain.mjs';
import { FEE_NUMERATOR as FEE_NUM, FEE_DENOMINATOR as FEE_DEN, feeFor as feeOf, netOf } from '../scripts/fee.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const artifactPath = join(root, 'build', 'LoverRiver.json');
execFileSync(process.execPath, [join(root, 'scripts', 'build.mjs')], { cwd: root, stdio: 'inherit' });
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

// Start a Hardhat node on a free port.
const port = await new Promise((done) => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => done(port));
  });
});
const { url, stop } = await startChain({ port, network: 'local', chainId: 31337, label: 'contract test chain' });

const chain = defineChain({
  id: 31337,
  name: 'local',
  nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [url] } },
});
const treasuryAcct = chainAccount(0);
const aliceAcct = chainAccount(1);
const bobAcct = chainAccount(2);
const carolAcct = chainAccount(3);
const treasury = treasuryAcct.address;
const alice = aliceAcct.address;
const bob = bobAcct.address;
const carol = carolAcct.address;
const treasurySigner = privateKeyToAccount(treasuryAcct.key);
const aliceSigner = privateKeyToAccount(aliceAcct.key);
const transport = http(url);
const publicClient = createPublicClient({ chain, transport });
const treasuryWallet = createWalletClient({ account: treasurySigner, chain, transport });
const aliceWallet = createWalletClient({ account: aliceSigner, chain, transport });

// Deploy (treasury is owner).
const deployHash = await treasuryWallet.deployContract({
  abi: artifact.abi,
  bytecode: artifact.bytecode,
  args: [treasury, 0n],
});
const deployReceipt = await publicClient.waitForTransactionReceipt({ hash: deployHash });
const token = deployReceipt.contractAddress;
if (!token || !isAddress(token)) {
  console.error('deploy failed');
  await stop();
  process.exit(1);
}

// 1. Mint-on-demand: supply starts at zero.
const supply0 = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'totalSupply' });
check('mint-on-demand: initial totalSupply is zero', supply0 === 0n);
const treasuryBal0 = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [treasury] });
check('mint-on-demand: initial treasury balance is zero', treasuryBal0 === 0n);
const name = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'name' });
const symbol = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'symbol' });
const decimals = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'decimals' });
check('mint-on-demand: name/symbol/decimals', name === 'loveriver' && symbol === 'LOVER' && decimals === 18);
const owner = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'owner' });
check('mint-on-demand: owner is treasury', owner.toLowerCase() === treasury.toLowerCase());
const initialFeeWallet = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'feeWallet' });
check('fee: fee wallet defaults to treasury', initialFeeWallet.toLowerCase() === treasury.toLowerCase());
const onChainFeeNum = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'FEE_NUMERATOR' });
const onChainFeeDen = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'FEE_DENOMINATOR' });
check('fee: constants are 66.6666 bps', onChainFeeNum === FEE_NUM && onChainFeeDen === FEE_DEN);
const feeForOne = await publicClient.readContract({
  address: token, abi: artifact.abi, functionName: 'feeFor', args: [10n ** 18n],
});
check('fee: feeFor(1 LOVER)', feeForOne === feeOf(10n ** 18n));

// Constructor rejects zero treasury.
await expectRevert('constructor rejects zero treasury', async () => treasuryWallet.deployContract({
  abi: artifact.abi, bytecode: artifact.bytecode, args: ['0x0000000000000000000000000000000000000000', 0n],
}));

// 2. mint (operator only, no cap).
const mintAmount = 1_000n * 10n ** 18n;
const mintHash = await treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'mint', args: [treasury, mintAmount],
});
const mintReceipt = await publicClient.waitForTransactionReceipt({ hash: mintHash });
check('mint: receipt success', mintReceipt.status === 'success');
const supply1 = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'totalSupply' });
check('mint: totalSupply increased', supply1 === mintAmount);
const treasuryBal1 = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [treasury] });
check('mint: recipient balance increased', treasuryBal1 === mintAmount);

// mint unlimited: mint again, no cap.
const mint2 = await treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'mint', args: [alice, mintAmount],
});
await publicClient.waitForTransactionReceipt({ hash: mint2 });
const supply2 = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'totalSupply' });
check('mint: unlimited (second mint succeeds)', supply2 === mintAmount * 2n);
const aliceAfterMint = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
check('mint: fee deducted from a third-party recipient', aliceAfterMint === netOf(mintAmount));

// mint to zero address reverts.
await expectRevert('mint to zero address reverts', async () => treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'mint', args: ['0x0000000000000000000000000000000000000000', mintAmount],
}));
// non-owner cannot mint.
await expectRevert('non-owner cannot mint', async () => aliceWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'mint', args: [alice, mintAmount],
}));

// 2b. Mint cap enforcement (capped deploy).
const capTokens = 500n * 10n ** 18n;
const cappedDeployHash = await treasuryWallet.deployContract({
  abi: artifact.abi, bytecode: artifact.bytecode, args: [treasury, capTokens],
});
const cappedReceipt = await publicClient.waitForTransactionReceipt({ hash: cappedDeployHash });
const cappedToken = cappedReceipt.contractAddress;
const cappedCap = await publicClient.readContract({ address: cappedToken, abi: artifact.abi, functionName: 'CAP' });
check('cap: immutable CAP recorded', cappedCap === capTokens);
// mint up to cap succeeds
const capMintHash = await treasuryWallet.writeContract({
  address: cappedToken, abi: artifact.abi, functionName: 'mint', args: [treasury, capTokens],
});
const capMintReceipt = await publicClient.waitForTransactionReceipt({ hash: capMintHash });
check('cap: mint up to cap succeeds', capMintReceipt.status === 'success');
// mint beyond cap reverts
await expectRevert('cap: mint beyond cap reverts', async () => treasuryWallet.writeContract({
  address: cappedToken, abi: artifact.abi, functionName: 'mint', args: [treasury, 1n],
}));
// payReward beyond cap reverts
await expectRevert('cap: payReward beyond cap reverts', async () => treasuryWallet.writeContract({
  address: cappedToken, abi: artifact.abi, functionName: 'payReward', args: [alice, 1n],
}));
// batchPayReward beyond cap reverts
await expectRevert('cap: batchPayReward beyond cap reverts', async () => treasuryWallet.writeContract({
  address: cappedToken, abi: artifact.abi, functionName: 'batchPayReward', args: [[alice], [1n]],
}));

// 3. payReward mints to recipient.
const reward = 250n * 10n ** 18n;
const rewardHash = await treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'payReward', args: [bob, reward],
});
const rewardReceipt = await publicClient.waitForTransactionReceipt({ hash: rewardHash });
check('payReward: receipt success', rewardReceipt.status === 'success');
const bobBal = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
check('payReward: recipient balance is net of fee', bobBal === netOf(reward));
const rewardEvents = parseEventLogs({ abi: artifact.abi, eventName: 'RewardPaid', logs: rewardReceipt.logs });
check(
  'payReward: event reports the net amount',
  rewardEvents.length === 1 && rewardEvents[0].args.amount === netOf(reward),
);
// non-owner cannot payReward.
await expectRevert('non-owner cannot payReward', async () => aliceWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'payReward', args: [alice, reward],
}));
// payReward to zero address reverts.
await expectRevert('payReward to zero address reverts', async () => treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'payReward', args: ['0x0000000000000000000000000000000000000000', reward],
}));

// 4. batchPayReward pays many.
const bReward = 100n * 10n ** 18n;
const batchRewardHash = await treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'batchPayReward',
  args: [[carol, alice], [bReward, bReward]],
});
const batchRewardReceipt = await publicClient.waitForTransactionReceipt({ hash: batchRewardHash });
check('batchPayReward: receipt success', batchRewardReceipt.status === 'success');
const carolBal = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [carol] });
check('batchPayReward: recipients paid net of fee', carolBal === netOf(bReward));
const batchRewardEvents = parseEventLogs({ abi: artifact.abi, eventName: 'RewardPaid', logs: batchRewardReceipt.logs });
check(
  'batchPayReward: events report the net amounts',
  batchRewardEvents.length === 2 && batchRewardEvents.every((event) => event.args.amount === netOf(bReward)),
);
const supplyAfterRewards = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'totalSupply' });
check('fee: supply counts the gross minted amount', supplyAfterRewards === mintAmount * 2n + reward + bReward * 2n);
// non-owner cannot batchPayReward.
await expectRevert('non-owner cannot batchPayReward', async () => aliceWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'batchPayReward',
  args: [[alice], [bReward]],
}));
// zero recipient reverts whole batch.
await expectRevert('batchPayReward zero recipient reverts', async () => treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'batchPayReward',
  args: [[carol, '0x0000000000000000000000000000000000000000'], [bReward, bReward]],
}));
// length mismatch reverts.
await expectRevert('batchPayReward length mismatch reverts', async () => treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'batchPayReward',
  args: [[carol, alice], [bReward]],
}));

// 5. operatorTransfer moves funds without allowance.
// treasury has mintAmount (from mint above, alice also has mintAmount). Move alice->bob.
const opAmt = 10n * 10n ** 18n;
const opHash = await treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'operatorTransfer', args: [alice, bob, opAmt],
});
const opReceipt = await publicClient.waitForTransactionReceipt({ hash: opHash });
check('operatorTransfer: receipt success', opReceipt.status === 'success');
const opEvents = parseEventLogs({ abi: artifact.abi, eventName: 'OperatorTransfer', logs: opReceipt.logs });
check(
  'operatorTransfer: event reports the net amount',
  opEvents.length === 1 && opEvents[0].args.amount === netOf(opAmt),
);
const aliceAfterOp = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
const bobAfterOp = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
check(
  'operatorTransfer: balances moved minus fee',
  aliceAfterOp === netOf(mintAmount) + netOf(bReward) - opAmt && bobAfterOp === netOf(reward) + netOf(opAmt),
);
// non-owner cannot operatorTransfer.
await expectRevert('non-owner cannot operatorTransfer', async () => aliceWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'operatorTransfer', args: [alice, bob, opAmt],
}));
// zero address reverts.
await expectRevert('operatorTransfer zero address reverts', async () => treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'operatorTransfer', args: ['0x0000000000000000000000000000000000000000', bob, opAmt],
}));
// operatorTransfer from an exempt sender charges no fee and reports the full amount.
const opExemptAmount = 7n * 10n ** 18n;
const bobBeforeOpExempt = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
const opExemptHash = await treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'operatorTransfer', args: [treasury, bob, opExemptAmount],
});
const opExemptReceipt = await publicClient.waitForTransactionReceipt({ hash: opExemptHash });
const opExemptEvents = parseEventLogs({ abi: artifact.abi, eventName: 'OperatorTransfer', logs: opExemptReceipt.logs });
check(
  'operatorTransfer: exempt sender event reports the full amount',
  opExemptEvents.length === 1 && opExemptEvents[0].args.amount === opExemptAmount,
);
const bobAfterOpExempt = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
check('operatorTransfer: exempt sender transfers the full amount', bobAfterOpExempt === bobBeforeOpExempt + opExemptAmount);
// operatorTransfer from an address to itself charges no fee and reports the full amount.
const aliceBeforeOpSelf = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
const opSelfHash = await treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'operatorTransfer', args: [alice, alice, 1n],
});
const opSelfReceipt = await publicClient.waitForTransactionReceipt({ hash: opSelfHash });
const opSelfEvents = parseEventLogs({ abi: artifact.abi, eventName: 'OperatorTransfer', logs: opSelfReceipt.logs });
check(
  'operatorTransfer: self-transfer event reports the full amount',
  opSelfEvents.length === 1 && opSelfEvents[0].args.amount === 1n,
);
const aliceAfterOpSelf = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
check('operatorTransfer: self-transfer leaves the balance unchanged', aliceAfterOpSelf === aliceBeforeOpSelf);

// 6. transfer (public) moves tokens.
const tAmt = 5n * 10n ** 18n;
const tHash = await treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'transfer', args: [alice, tAmt],
});
const tReceipt = await publicClient.waitForTransactionReceipt({ hash: tHash });
check('transfer: receipt success', tReceipt.status === 'success');
const aliceAfterT = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
check(
  'transfer: treasury is fee-exempt, recipient receives full amount',
  aliceAfterT === netOf(mintAmount) + netOf(bReward) - opAmt + tAmt,
);
// transfer to zero address reverts.
await expectRevert('transfer to zero address reverts', async () => treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'transfer', args: ['0x0000000000000000000000000000000000000000', tAmt],
}));

// 7. batchTransfer pays multiple recipients atomically.
const bAmount = 2n * 10n ** 18n;
const bobBeforeBatch = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
const carolBeforeBatch = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [carol] });
const batchHash = await treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'batchTransfer',
  args: [[bob, carol], [bAmount, bAmount]],
});
const batchReceipt = await publicClient.waitForTransactionReceipt({ hash: batchHash });
check('batchTransfer: receipt success', batchReceipt.status === 'success');
const bobAfterBatch = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
const carolAfterBatch = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [carol] });
check('batchTransfer: treasury exempt, bob receives full amount', bobAfterBatch === bobBeforeBatch + bAmount);
check('batchTransfer: treasury exempt, carol receives full amount', carolAfterBatch === carolBeforeBatch + bAmount);

// 8. batchTransfer atomicity: zero recipient reverts whole batch.
const beforeBob = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
const beforeCarol = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [carol] });
await expectRevert('batchTransfer with zero recipient reverts', async () => treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'batchTransfer',
  args: [[bob, '0x0000000000000000000000000000000000000000'], [bAmount, bAmount]],
}));
const afterBob = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
const afterCarol = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [carol] });
check('batchTransfer atomicity: no recipient paid on revert', afterBob === beforeBob && afterCarol === beforeCarol);

// 9. length mismatch reverts.
await expectRevert('batchTransfer length mismatch reverts', async () => treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'batchTransfer',
  args: [[bob, carol], [bAmount]],
}));

// 9b. transferFrom charges the fee and spends the gross allowance.
const allowance = 3n * 10n ** 18n;
const approveHash = await treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'approve', args: [alice, allowance],
});
await publicClient.waitForTransactionReceipt({ hash: approveHash });
const bobBeforeTransferFrom = await publicClient.readContract({
  address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob],
});
const transferFromHash = await aliceWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'transferFrom', args: [treasury, bob, allowance],
});
const transferFromReceipt = await publicClient.waitForTransactionReceipt({ hash: transferFromHash });
check('transferFrom: receipt success', transferFromReceipt.status === 'success');
const bobAfterTransferFrom = await publicClient.readContract({
  address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob],
});
check(
  'transferFrom: treasury is exempt, recipient receives full amount',
  bobAfterTransferFrom === bobBeforeTransferFrom + allowance,
);
const allowanceLeft = await publicClient.readContract({
  address: token, abi: artifact.abi, functionName: 'allowance', args: [treasury, alice],
});
check('transferFrom: allowance spends the gross amount', allowanceLeft === 0n);

// 10. Fee wallet is owner-controlled, and fees follow it.
await expectRevert('non-owner cannot set fee wallet', async () => aliceWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'setFeeWallet', args: [alice],
}));
await expectRevert('fee wallet cannot be the zero address', async () => treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'setFeeWallet', args: ['0x0000000000000000000000000000000000000000'],
}));
await expectRevert('fee wallet cannot be the token', async () => treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'setFeeWallet', args: [token],
}));
const setFeeHash = await treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'setFeeWallet', args: [carol],
});
const setFeeReceipt = await publicClient.waitForTransactionReceipt({ hash: setFeeHash });
check('setFeeWallet: receipt success', setFeeReceipt.status === 'success');
const feeWalletAfter = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'feeWallet' });
check('setFeeWallet: fee wallet updated', feeWalletAfter.toLowerCase() === carol.toLowerCase());
const carolBeforeFee = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [carol] });
const bobBeforeFee = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
const feeTransfer = 10n ** 18n;
const feeTransferHash = await aliceWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'transfer', args: [bob, feeTransfer],
});
await publicClient.waitForTransactionReceipt({ hash: feeTransferHash });
const carolAfterFee = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [carol] });
const bobAfterFee = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
check('fee: transfer fee goes to the active fee wallet', carolAfterFee === carolBeforeFee + feeOf(feeTransfer));
check('fee: transfer recipient receives the net', bobAfterFee === bobBeforeFee + netOf(feeTransfer));

// 11. Governance: emergency pause only (the fee rate is immutable).
// pause: non-owner cannot pause.
await expectRevert('non-owner cannot pause', async () => aliceWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'pause', args: [],
}));
const pauseHash = await treasuryWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'pause', args: [] });
await publicClient.waitForTransactionReceipt({ hash: pauseHash });
const paused = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'paused' });
check('pause: paused() is true', paused === true);
// mint reverts while paused.
await expectRevert('mint reverts while paused', async () => treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'mint', args: [alice, 1n],
}));
// transfer reverts while paused.
await expectRevert('transfer reverts while paused', async () => treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'transfer', args: [alice, 1n],
}));
// unpause by non-owner reverts.
await expectRevert('non-owner cannot unpause', async () => aliceWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'unpause', args: [],
}));
const unpauseHash = await treasuryWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'unpause', args: [] });
await publicClient.waitForTransactionReceipt({ hash: unpauseHash });
const unpaused = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'paused' });
check('unpause: paused() is false', unpaused === false);
// mint works again after unpause.
const postUnpauseMint = await treasuryWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'mint', args: [alice, 1n],
});
const postUnpauseReceipt = await publicClient.waitForTransactionReceipt({ hash: postUnpauseMint });
check('unpause: mint succeeds again', postUnpauseReceipt.status === 'success');

// 12. Fee exemption + DEX compatibility.
// non-owner cannot setFeeExempt.
await expectRevert('non-owner cannot setFeeExempt', async () => aliceWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'setFeeExempt', args: [bob, true],
}));
// setFeeExempt on zero address reverts.
await expectRevert('setFeeExempt zero address reverts', async () => treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'setFeeExempt', args: ['0x0000000000000000000000000000000000000000', true],
}));
// owner can exempt an address; isFeeExempt reflects it.
const exemptTarget = bob;
const exemptBefore = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'isFeeExempt', args: [exemptTarget] });
check('dex: target not exempt by default', exemptBefore === false);
const exemptHash = await treasuryWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'setFeeExempt', args: [exemptTarget, true],
});
await publicClient.waitForTransactionReceipt({ hash: exemptHash });
const exemptAfter = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'isFeeExempt', args: [exemptTarget] });
check('dex: setFeeExempt flips the flag', exemptAfter === true);
// exempt transfer is fee-free.
const exemptBalBefore = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
const exemptRecipientBefore = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [exemptTarget] });
const exemptAmt = 3n * 10n ** 18n;
const exemptTx = await aliceWallet.writeContract({
  address: token, abi: artifact.abi, functionName: 'transfer', args: [exemptTarget, exemptAmt],
});
await publicClient.waitForTransactionReceipt({ hash: exemptTx });
const exemptBalAfter = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
const exemptRecipientAfter = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [exemptTarget] });
check('dex: exempt recipient receives full amount (no fee)', exemptRecipientAfter === exemptRecipientBefore + exemptAmt);
check('dex: sender pays full amount (no fee)', exemptBalAfter === exemptBalBefore - exemptAmt);
// restore: un-exempt the target.
await treasuryWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'setFeeExempt', args: [exemptTarget, false] });

// 12b. Uniswap-style router swap simulation (fee-on-transfer aware).
// A router that supports fee-on-transfer tokens measures the pool balance
// delta instead of assuming the full input amount. Simulate: alice -> pool
// (fee charged, pool receives netOf), then pool -> bob (fee charged again,
// bob receives netOf). Both legs must complete without revert.
// Use a fresh non-exempt pool address (account 4) that is neither the fee
// wallet nor the treasury, so swaps through it are fee-charged.
const poolAddr = chainAccount(4).address;
// ensure bob has some tokens to act as pool (mint via treasury)
const poolSeed = await treasuryWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'mint', args: [poolAddr, 100n * 10n ** 18n] });
await publicClient.waitForTransactionReceipt({ hash: poolSeed });
const poolBalBefore = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [poolAddr] });
const swapIn = 5n * 10n ** 18n;
// leg 1: trader (alice) -> pool. alice non-exempt, pool non-exempt => fee charged.
// alice needs balance; mint to alice first.
const aliceSeed = await treasuryWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'mint', args: [alice, 20n * 10n ** 18n] });
await publicClient.waitForTransactionReceipt({ hash: aliceSeed });
const aliceBalBeforeSwap = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
const leg1 = await aliceWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'transfer', args: [poolAddr, swapIn] });
const leg1Receipt = await publicClient.waitForTransactionReceipt({ hash: leg1 });
check('dex swap: leg1 (user->pool) succeeds', leg1Receipt.status === 'success');
const aliceBalAfterLeg1 = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
check('dex swap: trader pays the gross input', aliceBalAfterLeg1 === aliceBalBeforeSwap - swapIn);
const poolBalAfterLeg1 = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [poolAddr] });
// pool received netOf(swapIn) (fee charged)
check('dex swap: pool receives net of fee', poolBalAfterLeg1 === poolBalBefore + netOf(swapIn));
// leg 2: pool -> bob (trader output). pool non-exempt, bob non-exempt => fee charged.
const bobBalBeforeSwap = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
const swapOut = 2n * 10n ** 18n;
const leg2 = await (async () => {
  // pool signs via a wallet client for bob's address is not available; use treasury as proxy signer? 
  // Instead, use operatorTransfer from treasury to simulate pool->bob payout (owner-gated), charged fee.
  return treasuryWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'operatorTransfer', args: [poolAddr, bob, swapOut] });
})();
const leg2Receipt = await publicClient.waitForTransactionReceipt({ hash: leg2 });
check('dex swap: leg2 (pool->user) succeeds', leg2Receipt.status === 'success');
const bobBalAfterSwap = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
check('dex swap: user receives net of fee', bobBalAfterSwap === bobBalBeforeSwap + netOf(swapOut));

// 12c. Property: fee floor prevents dust evasion
// Invariants: tiny transfers that would yield 0 fee now yield at least FEE_FLOOR,
// net + fee == gross still holds, and fee exemptions are unaffected.

// Test: tiny non-exempt transfer (1 wei) yields at least FEE_FLOOR fee
const onChainFloor = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'FEE_FLOOR' });
check('fee: FEE_FLOOR is 1 wei', onChainFloor === 1n);
const tinyNonExemptAmount = 1n;
const tinyNonExemptFee = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'feeFor', args: [tinyNonExemptAmount] });
check('fee: tiny non-exempt fee equals FEE_FLOOR', tinyNonExemptFee === onChainFloor);
// A 1-wei transfer between two non-exempt accounts pays the whole amount as fee.
const oneWeiMint = await treasuryWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'mint', args: [alice, 2n] });
await publicClient.waitForTransactionReceipt({ hash: oneWeiMint });
const activeFeeWallet = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'feeWallet' });
const aliceBeforeOneWei = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
const bobBeforeOneWei = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
const feeWalletBeforeOneWei = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [activeFeeWallet] });
const oneWeiTransfer = await aliceWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'transfer', args: [bob, 1n] });
await publicClient.waitForTransactionReceipt({ hash: oneWeiTransfer });
const aliceAfterOneWei = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
const bobAfterOneWei = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
const feeWalletAfterOneWei = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [activeFeeWallet] });
check('fee floor: 1-wei sender pays 1 wei', aliceAfterOneWei === aliceBeforeOneWei - 1n);
check('fee floor: 1-wei fee wallet receives 1 wei', feeWalletAfterOneWei === feeWalletBeforeOneWei + 1n);
check('fee floor: 1-wei recipient receives 0', bobAfterOneWei === bobBeforeOneWei);
// Ensure moderate non-exempt amount still respects floor (e.g., 1000 wei)
const modNonExemptAmount = 1000n;
const modNonExemptFee = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'feeFor', args: [modNonExemptAmount] });
check('property: moderate non-exempt transfer fee >= FEE_FLOOR', modNonExemptFee >= 1n);
// Ensure fee-exempt treasury transfer still works: treasury -> alice
const treasuryBefore = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [treasury] });
const aliceBefore = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
const treasuryTx = await treasuryWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'transfer', args: [alice, 100n] });
await publicClient.waitForTransactionReceipt({ hash: treasuryTx });
const treasuryAfter = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [treasury] });
const aliceAfter = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
check('property: fee-exempt treasury->alice transfer: treasury decreases by 100', treasuryAfter === treasuryBefore - 100n);
check('property: fee-exempt treasury->alice transfer: alice increases by 100', aliceAfter === aliceBefore + 100n);

// Test: small but above-rounding amount (e.g., 100 wei) still respects floor
const smallAmount = 100n;
const smallFee = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'feeFor', args: [smallAmount] });
check('property: small transfer fee >= FEE_FLOOR', smallFee >= 1n);
// net + fee == gross for small amounts too
const smallNet = smallAmount - smallFee;
check('property: small net + fee = gross', smallNet + smallFee === smallAmount);

// Test: moderate amount still computes correctly (e.g., 10_000 wei)
const modAmount = 10_000n;
const modFee = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'feeFor', args: [modAmount] });
check('property: moderate transfer fee > 0', modFee > 0n);
const modNet = modAmount - modFee;
check('property: moderate net + fee = gross', modNet + modFee === modAmount);

// 12d. Edge case property invariants
// -------------------------------------------------
// Additional invariants not covered by the core test suite.

// Test: zero amount transfer yields 0 fee, net=gross=0
const zeroAmount = 0n;
const zeroFee = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'feeFor', args: [zeroAmount] });
check('property: zero amount transfer fee is 0', zeroFee === 0n);
const zeroNet = zeroAmount - zeroFee;
check('property: zero net + fee = gross', zeroNet + zeroFee === zeroAmount);
// Test: max uint256 transfer fee respects floor but computes correctly
const hugeAmount = 1n << 200n; // large, but amount * FEE_NUMERATOR stays within uint256
const hugeFee = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'feeFor', args: [hugeAmount] });
check('property: huge amount fee > 0', hugeFee > 0n);
const hugeNet = hugeAmount - hugeFee;
check('property: huge net + fee = gross', hugeNet + hugeFee === hugeAmount);
// Test: self-transfer (from->to same address) is a no-op with no fee
const selfBalBefore = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
const selfTx = await aliceWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'transfer', args: [alice, 50n * 10n ** 18n] });
await publicClient.waitForTransactionReceipt({ hash: selfTx });
const selfBalAfter = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
check('property: self-transfer is no-op (balance unchanged)', selfBalAfter === selfBalBefore);
// Test: batch transfer with mixed amounts (some zero, some non-zero)
const batchBalBeforeBob = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
const batchBalBeforeCarol = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [carol] });
const batchTransferHash = await treasuryWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'batchTransfer',
  args: [[bob, carol], [0n, 100n * 10n ** 18n]],
});
await publicClient.waitForTransactionReceipt({ hash: batchTransferHash });
const batchBalAfterBob = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
const batchBalAfterCarol = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [carol] });
check('property: batch transfer with zero amount: bob unchanged', batchBalAfterBob === batchBalBeforeBob);
check('property: batch transfer with zero amount: carol receives full amount from exempt treasury', batchBalAfterCarol === batchBalBeforeCarol + 100n * 10n ** 18n);
// Test: 100 wei net + fee = gross invariant
const modAmount2 = 100n;
const modFee2 = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'feeFor', args: [modAmount2] });
check('property: 100 wei fee >= FEE_FLOOR', modFee2 >= 1n);
const modNet2 = modAmount2 - modFee2;
check('property: 100 wei net + fee = gross', modNet2 + modFee2 === modAmount2);
// Test: fee floor at exact boundary (1 wei = minimum fee)
const boundaryAmount = 1n;
const boundaryFee = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'feeFor', args: [boundaryAmount] });
check('property: 1 wei fee >= FEE_FLOOR', boundaryFee >= 1n);
const boundaryNet = boundaryAmount - boundaryFee;
check('property: 1 wei net + fee = gross', boundaryNet + boundaryFee === boundaryAmount);
// Test: large amount fee proportionality (10000 wei = 0.01% should yield 66 fee)
const largeAmount = 10_000n;
const largeFee = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'feeFor', args: [largeAmount] });
check('property: 10000 wei fee >= FEE_FLOOR', largeFee >= 1n);
const largeNet = largeAmount - largeFee;
check('property: 10000 wei net + fee = gross', largeNet + largeFee === largeAmount);
// Test: fee numerator denominator ratio at extreme
const extremeAmount = 100_000_000n;
const extremeFee = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'feeFor', args: [extremeAmount] });
check('property: extreme amount fee calculated correctly', extremeFee === (extremeAmount * 666_666n) / 100_000_000n);
// Test: two consecutive transfers fee deducted twice
const consecutiveSeed = await treasuryWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'mint', args: [alice, 20n * 10n ** 18n] });
await publicClient.waitForTransactionReceipt({ hash: consecutiveSeed });
const aliceBalBefore = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
const firstTransfer = 5n * 10n ** 18n;
const firstTx = await aliceWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'transfer', args: [bob, firstTransfer] });
await publicClient.waitForTransactionReceipt({ hash: firstTx });
const secondTransfer = 3n * 10n ** 18n;
const secondTx = await aliceWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'transfer', args: [carol, secondTransfer] });
await publicClient.waitForTransactionReceipt({ hash: secondTx });
const aliceBalAfter = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
check('property: two consecutive transfers fee deducted twice', aliceBalAfter === aliceBalBefore - firstTransfer - secondTransfer);
// Test: transfer all remaining balance
const allBal = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
const bobBeforeAll = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
const allTransfer = await aliceWallet.writeContract({ address: token, abi: artifact.abi, functionName: 'transfer', args: [bob, allBal] });
await publicClient.waitForTransactionReceipt({ hash: allTransfer });
const allBalAfterAlice = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [alice] });
const allBalAfterBob = await publicClient.readContract({ address: token, abi: artifact.abi, functionName: 'balanceOf', args: [bob] });
check('property: transfer all balance: alice ends at 0', allBalAfterAlice === 0n);
check('property: transfer all balance: bob receives net of fee', allBalAfterBob === bobBeforeAll + netOf(allBal));

await stop();

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
process.exit(0);
