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
import { toHex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// Must match the mnemonic in hardhat.config.js.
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
 * Starts `hardhat node` on `port` and resolves once it answers with `chainId`.
 * The returned `stop()` is bounded, so shutdown cannot hang a suite either.
 */
export async function startChain({ port, network, chainId, label }) {
  const url = `http://127.0.0.1:${port}`;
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
  // The node announces its own bind. Waiting for that line, rather than just for
  // something to answer on the port, is what proves the RPC below is served by
  // this child: anything else already listening on the port (a forgotten node, a
  // colleague's) would answer "ready" on the same chain id and then be driven by
  // the suite as if it were ours.
  const announced = new RegExp(`Started .* at http://(?:127\\.0\\.0\\.1|0\\.0\\.0\\.0|localhost):${port}\\b`);
  while (Date.now() < deadline) {
    if (exitedWith) {
      const how = exitedWith.signal ? `signal ${exitedWith.signal}` : `code ${exitedWith.code}`;
      throw new Error(`${label} exited before it was ready (${how}):\n${log.trim()}`);
    }
    if (announced.test(log) && child.exitCode === null) {
      try {
        if ((await rpc(url, 'eth_chainId')) === expected) {
          return { url, stop: () => stopChain(child, label, log) };
        }
      } catch {
        // The socket is not accepting yet, or the node is still starting.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  child.kill('SIGKILL');
  throw new Error(`${label} did not answer on ${url} within ${READY_TIMEOUT_MS}ms:\n${log.trim()}`);
}
