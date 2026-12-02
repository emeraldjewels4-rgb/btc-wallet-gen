#!/usr/bin/env node
/**
 * Starts and stops the rehearsal chain, and checks that no `hardhat node` child
 * survives either the stop or a startup that failed after the node was serving.
 *
 * The rehearsals prove the chain works on Linux and macOS, where a killed child
 * dies on SIGTERM. Windows has no signals - Node emulates them with
 * TerminateProcess - and the cleanup path that stops a live child when startup
 * fails had never run there. This test does only that, cheaply enough for a
 * Windows CI job of its own.
 *
 * A child is identified by the port this test pinned, so the process table is the
 * authority rather than the child handle: a surviving node would be found even if
 * the helper lost track of it.
 *
 * Run: npm run test:chain
 */

import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { chainAccount, startChain } from './local-chain.mjs';
import { annotateFailure } from './annotate.mjs';

const CHAIN_ID = 31337;
// The `local` network answers 31337, so this id can never be reached and the
// helper must give up - after its own timeout - while the node is still serving.
const UNREACHABLE_CHAIN_ID = 11155111;
const GONE_TIMEOUT_MS = 5000;

let failures = 0;
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  PASS  ${label}`);
    return;
  }
  failures += 1;
  annotateFailure(label, detail);
  console.log(`  FAIL  ${label}${detail ? ` -> ${detail}` : ''}`);
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function rpc(url, method, params = []) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = await response.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

/**
 * Pids of `hardhat node` processes started on `port`. Both halves of the marker
 * are required, so an unrelated process that happens to hold the number is not
 * counted and the helper's own child cannot be missed.
 *
 * The name test is what keeps the query from finding itself: on Windows the
 * command line of the PowerShell process running this query contains both
 * markers as literal text, so without it every poll counts one phantom process
 * and "nothing left behind" can never be true.
 */
function chainProcesses(port) {
  const marker = `--port ${port}`;
  if (process.platform === 'win32') {
    const script =
      'Get-CimInstance Win32_Process | ' +
      `Where-Object { $_.Name -ieq 'node.exe' -and $_.CommandLine -and $_.CommandLine.Contains('hardhat') -and $_.CommandLine.Contains('${marker}') } | ` +
      'ForEach-Object { $_.ProcessId }';
    const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
    if (result.error) throw new Error(`could not list Windows processes: ${result.error.message}`);
    if (result.status !== 0) throw new Error(`could not list Windows processes: ${(result.stderr ?? '').trim()}`);
    return result.stdout
      .split(/\s+/)
      .filter(Boolean)
      .map(Number)
      .filter((pid) => Number.isInteger(pid));
  }
  const result = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
  if (result.error) throw new Error(`could not list processes: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`could not list processes: ${(result.stderr ?? '').trim()}`);
  return result.stdout
    .split('\n')
    .filter((line) => line.includes('hardhat') && line.includes(marker))
    .map((line) => Number(line.trim().split(/\s+/)[0]))
    .filter((pid) => Number.isInteger(pid) && pid !== process.pid);
}

/** Waits for the process table to stop naming `port`, so a slow exit is not a failure. */
async function checkGone(port, label) {
  const deadline = Date.now() + GONE_TIMEOUT_MS;
  let pids = chainProcesses(port);
  while (pids.length > 0 && Date.now() < deadline) {
    await delay(300);
    pids = chainProcesses(port);
  }
  check(`${label}: no chain process left behind`, pids.length === 0, `still running: ${pids.join(', ')}`);
}

console.log(`chain lifecycle on ${process.platform}, node ${process.version}\n`);

console.log('== start, then stop ==');
const port = await freePort();
let chain = null;
try {
  chain = await startChain({ port, network: 'local', chainId: CHAIN_ID, label: 'the lifecycle chain' });
  check('the chain starts on the port it was given', chain.port === port && chain.url === `http://127.0.0.1:${port}`, `${chain.url}`);
  check('it answers with the expected chain id', (await rpc(chain.url, 'eth_chainId')) === `0x${CHAIN_ID.toString(16)}`);
  check(
    'it funds the account the suites sign with',
    (await rpc(chain.url, 'eth_accounts'))[0].toLowerCase() === chainAccount(0).address.toLowerCase(),
  );
  // If this fails the detector is blind, and every "nothing left behind" check
  // below would pass for the wrong reason. At least one, because how many
  // processes a `hardhat node` run amounts to is the tool's business, not ours.
  check('the running chain is visible in the process table', chainProcesses(port).length >= 1, `pids: ${chainProcesses(port).join(', ')}`);
} catch (err) {
  check('the chain starts', false, err.message);
}

if (chain) {
  await chain.stop();
  await checkGone(port, 'after stop()');
  try {
    await chain.stop();
    check('a second stop() is a no-op', true);
  } catch (err) {
    check('a second stop() is a no-op', false, err.message);
  }
}

console.log('\n== startup that fails after the node is serving ==');
const failingPort = await freePort();
let failure = null;
try {
  await startChain({ port: failingPort, network: 'local', chainId: UNREACHABLE_CHAIN_ID, label: 'the mismatched chain' });
} catch (err) {
  failure = err;
}
check(
  'an unreachable chain id fails the startup instead of hanging',
  failure !== null && /did not answer as chain/.test(failure.message),
  failure ? failure.message.split('\n')[0] : 'startChain resolved',
);
await checkGone(failingPort, 'after the failed startup');

console.log('');
if (failures > 0) {
  console.log(`CHAIN LIFECYCLE TESTS FAILED: ${failures}`);
  process.exit(1);
}
console.log('CHAIN LIFECYCLE TESTS PASSED');
