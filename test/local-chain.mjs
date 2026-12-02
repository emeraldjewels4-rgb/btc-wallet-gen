/**
 * A throwaway JSON-RPC chain for the rehearsals.
 *
 * The suites used to load Ganache in-process. Ganache is archived and its
 * bundled server has no native build for current Node releases, so the chain now
 * runs as `hardhat node` in a child process: an EDR-simulated network whose
 * accounts, mnemonic and chain ids are defined in hardhat.config.js.
 *
 * Every wait here is bounded. A chain that never becomes ready, or never stops,
 * throws with the node's own output so the suite fails instead of hanging.
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress, toHex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// Must match the mnemonic in hardhat.config.js; startChain() fails if it does not.
export const CHAIN_MNEMONIC = 'test test test test test test test test test test test junk';

const READY_TIMEOUT_MS = 30000;
const STOP_TIMEOUT_MS = 10000;
const KILL_TIMEOUT_MS = 5000;

function hardhatCli() {
  const pkgPath = join(ROOT, 'node_modules', 'hardhat', 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.hardhat;
  if (!bin) throw new Error('the installed hardhat package has no bin entry');
  return join(dirname(pkgPath), bin);
}

/** The funded account at `index` on the simulated chain. */
export function chainAccount(index) {
  const account = mnemonicToAccount(CHAIN_MNEMONIC, { addressIndex: index });
  return { address: account.address, key: toHex(account.getHdKey().privateKey) };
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

async function settlesWithin(promise, ms) {
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return (await Promise.race([promise.then(() => true), deadline])) === true;
  } finally {
    clearTimeout(timer);
  }
}

async function stopChain(child, label, log) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  if (await settlesWithin(exited, STOP_TIMEOUT_MS)) return;
  child.kill('SIGKILL');
  if (await settlesWithin(exited, KILL_TIMEOUT_MS)) return;
  throw new Error(`${label} did not stop within ${STOP_TIMEOUT_MS + KILL_TIMEOUT_MS}ms, even after SIGKILL:\n${log.trim()}`);
}

/**
 * Fails with a message about the two files to fix when the node is not funding
 * the account the suites sign with. Without this the mismatch surfaces later as
 * an "insufficient funds" send, which points at the chain instead of at the
 * mnemonic that was edited in only one of the two places.
 */
async function assertPinnedAccount(url, label) {
  const accounts = await rpc(url, 'eth_accounts');
  const expected = chainAccount(0).address;
  if (!Array.isArray(accounts) || accounts.length === 0) {
    throw new Error(`${label} reports no funded accounts, so the treasury key cannot be used`);
  }
  const funded = getAddress(accounts[0]);
  if (funded !== getAddress(expected)) {
    throw new Error(
      `${label} funds ${funded} as its first account, but the suites derive ${expected} ` +
        'from the mnemonic pinned in test/local-chain.mjs: hardhat.config.js and CHAIN_MNEMONIC ' +
        'have drifted apart, so the same words must be in both',
    );
  }
}

/**
 * Starts `hardhat node` and resolves once it answers with `chainId`, on the port
 * the node chose (pass `port` only to pin one, e.g. when debugging by hand).
 * The returned `stop()` is bounded, so shutdown cannot hang a suite either.
 */
export async function startChain({ port = 0, network, chainId, label }) {
  const child = spawn(
    process.execPath,
    [hardhatCli(), 'node', '--network', network, '--hostname', '127.0.0.1', '--port', String(port)],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let log = '';
  const collect = (chunk) => {
    log += chunk;
    if (log.length > 8000) log = log.slice(-8000);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);

  let exitedWith = null;
  child.once('exit', (code, signal) => {
    exitedWith = { code, signal };
  });

  const deadline = Date.now() + READY_TIMEOUT_MS;
  const expected = `0x${chainId.toString(16)}`;
  // The node announces its own bind, and with port 0 that announcement is the
  // only way to learn it. Waiting for the line also proves the RPC below is
  // served by this child: something else answering on a pinned port would report
  // the same chain id and then be driven by the suite as if it were ours.
  const announced = /Started .* at http:\/\/(?:127\.0\.0\.1|0\.0\.0\.0|localhost):(\d+)\/?/;
  try {
    while (Date.now() < deadline) {
      if (exitedWith) {
        const how = exitedWith.signal ? `signal ${exitedWith.signal}` : `code ${exitedWith.code}`;
        throw new Error(`${label} exited before it was ready (${how}):\n${log.trim()}`);
      }
      const match = announced.exec(log);
      if (match && child.exitCode === null) {
        const chosen = Number(match[1]);
        if (!Number.isInteger(chosen) || chosen < 1 || chosen > 65535) {
          throw new Error(`${label} announced an unusable port (${match[1]}):\n${log.trim()}`);
        }
        const url = `http://127.0.0.1:${chosen}`;
        let matchesChainId = false;
        try {
          matchesChainId = (await rpc(url, 'eth_chainId')) === expected;
        } catch {
          // The socket is not accepting yet, or the node is still starting.
        }
        if (matchesChainId) {
          await assertPinnedAccount(url, label);
          return { url, port: chosen, stop: () => stopChain(child, label, log) };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`${label} did not answer as chain ${chainId} within ${READY_TIMEOUT_MS}ms:\n${log.trim()}`);
  } catch (err) {
    // Never leave a node behind: startup can fail after the chain is already
    // serving (a mnemonic mismatch, or an unusable announced port), and the suite
    // then exits without ever calling stop().
    await stopChain(child, label, log).catch(() => child.kill('SIGKILL'));
    throw err;
  }
}
