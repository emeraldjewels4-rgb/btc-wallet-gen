#!/usr/bin/env node
// Run: node test/doge-refill-test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const API_KEY = 'test-key';

function addresses(network) {
  const wallet = (seed) => {
    const key = ECPair.fromPrivateKey(Buffer.alloc(32, seed), { network });
    return {
      address: bitcoin.payments.p2pkh({ pubkey: key.publicKey, network }).address,
      wif: key.toWIF(),
    };
  };
  const treasury = wallet(1);
  const target = wallet(2);
  return { treasury: treasury.address, target: target.address, treasuryWif: treasury.wif };
}

function fakeUtxo(address, amount, index) {
  return {
    txHash: createHash('sha256').update(`${address}:${amount}:${index}`).digest('hex'),
    index,
    value: Number(amount),
    valueAsString: String(amount),
  };
}

function utxoSpec(entry) {
  if (entry !== null && typeof entry === 'object') {
    return {
      amount: entry.amount ?? entry.value,
      height: entry.height ?? 100,
      spent: entry.spent === true,
    };
  }
  return { amount: entry, height: 100, spent: false };
}

function amountToSats(amount) {
  const [whole, fraction = ''] = String(amount).split('.');
  return BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, '0').slice(0, 8));
}

// UTXO values are explicit DOGE. Each output gets a height; -1 is unconfirmed.
async function startTatum({ target = null, utxos = {}, rpc = {}, balance = null } = {}) {
  const requests = [];
  const rpcCalls = [];
  const infoByOutpoint = new Map();
  const state = { broadcastRaw: null };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const address = url.searchParams.get('address') ?? '';
    const chain = url.searchParams.get('chain') ?? '';
    const key = req.headers['x-api-key'];

    if (url.pathname === '/rpc') {
      let body = '';
      for await (const chunk of req) body += chunk;
      let payload;
      try {
        payload = JSON.parse(body);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bad JSON' } }));
        return;
      }
      rpcCalls.push({ method: payload.method, params: payload.params });
      if (key !== API_KEY) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `invalid key ${key ?? ''}` } }));
        return;
      }

      let result;
      if (payload.method === 'estimatesmartfee') {
        result = { feerate: rpc.feeRate ?? 0.02, blocks: 2 };
      } else if (payload.method === 'testmempoolaccept') {
        result = rpc.reject
          ? [{ allowed: false, 'reject-reason': rpc.reject }]
          : [{ allowed: true }];
      } else if (payload.method === 'sendrawtransaction') {
        state.broadcastRaw = payload.params[0];
        result = bitcoin.Transaction.fromHex(state.broadcastRaw).getId();
      } else {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `unknown method ${payload.method}` } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? 1, result }));
      return;
    }

    requests.push({
      path: url.pathname,
      chain,
      address,
      key,
      hash: url.searchParams.get('hash'),
      index: url.searchParams.get('index'),
      totalValue: url.searchParams.get('totalValue'),
    });
    if (key !== API_KEY) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        errorCode: 'subscription.invalid',
        message: `Unable to find valid subscription for '${key ?? ''}'`,
      }));
      return;
    }

    if (url.pathname === '/v4/data/blockchains/balance') {
      let raw = balance;
      if (balance !== null && typeof balance === 'object') raw = balance[address];
      if (raw === undefined || raw === null) {
        const specs = (utxos[address] ?? (address === target ? [] : ['100'])).map(utxoSpec);
        raw = specs
          .filter((spec) => !spec.spent && spec.height >= 0)
          .reduce((sum, spec) => sum + amountToSats(spec.amount), 0n)
          .toString();
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ balance: String(raw) }));
      return;
    }

    if (url.pathname === '/v4/data/blockchains/utxo/info') {
      const hash = url.searchParams.get('hash') ?? '';
      const index = Number(url.searchParams.get('index'));
      const info = infoByOutpoint.get(`${hash}:${index}`);
      if (!info) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ errorCode: 'not.found', message: 'utxo not found' }));
        return;
      }
      if (info.spent) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ statusCode: 403, message: 'Forbidden' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        value: Math.round(Number(info.amount) * 100_000_000),
        address: info.address,
        script: '76a914' + '00'.repeat(20) + '88ac',
        hash,
        index,
        height: info.height,
      }));
      return;
    }

    if (url.pathname === '/v4/data/utxos') {
      const specs = (utxos[address] ?? (address === target ? [] : ['100'])).map(utxoSpec);
      const list = specs.map((spec, index) => {
        const utxo = fakeUtxo(address, spec.amount, index);
        infoByOutpoint.set(`${utxo.txHash}:${utxo.index}`, {
          address,
          amount: spec.amount,
          height: spec.height,
          spent: spec.spent,
        });
        return { chain, address, ...utxo };
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(list));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ errorCode: 'not.found', message: 'not found' }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    rpcUrl: `http://127.0.0.1:${server.address().port}/rpc`,
    requests,
    rpcCalls,
    state,
    close: () => new Promise((done) => server.close(done)),
  };
}

async function run(args, env) {
  const child = spawn(process.execPath, [script, ...args], {
    env: { ...process.env, DOGEC_NOTIFIER: '', TATUM_API_KEY: API_KEY, TATUM_BALANCE_UNIT: 'koinu', ...env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const status = await new Promise((done) => child.on('exit', done));
  return { status, stdout, stderr };
}

// Live mode needs caps before it needs a key or a network.
{
  const coin = addresses(NETWORKS.mainnet);
  const result = spawnSync(process.execPath, [
    script, '--live', '--network', 'mainnet', '--to', coin.target, '--amount', '1',
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      DOGEC_TREASURY_ADDRESS: coin.treasury,
      TATUM_API_KEY: API_KEY,
      TATUM_DATA_API_URL: 'http://127.0.0.1:1',
    },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /--live needs explicit caps/);
}

// Testnet addresses, explicit DOGE UTXO values, and an exact 8-decimal amount.
{
  const coin = addresses(NETWORKS.testnet);
  const tatum = await startTatum({ utxos: { [coin.target]: ['2'] } });
  const result = await run(
    ['--network', 'testnet', '--to', coin.target, '--amount', '1.00000000', '--threshold', '1'],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DATA_API_URL: tatum.url, DOGEC_NETWORK: 'testnet' },
  );
  await tatum.close();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /holds 2\.00000000 DOGE in confirmed UTXOs, threshold 1\.00000000 DOGE/);
  assert.equal(tatum.requests[0].path, '/v4/data/utxos');
  assert.equal(tatum.requests[0].chain, 'doge-testnet');
  assert.equal(tatum.requests[0].address, coin.target);
  assert.equal(tatum.requests[0].key, API_KEY);
  assert.equal(tatum.requests[0].totalValue, '200000000000');
  assert.equal(tatum.requests[1].path, '/v4/data/blockchains/utxo/info');
  assert.equal(tatum.requests[1].chain, 'doge-testnet');
  assert.equal(tatum.requests.some((request) => request.path.includes('/balance')), false);
}

// An unconfirmed target output must not count toward the threshold.
{
  const coin = addresses(NETWORKS.mainnet);
  const tatum = await startTatum({
    target: coin.target,
    utxos: {
      [coin.target]: [{ amount: '2', height: -1 }, { amount: '1', height: 100 }],
      [coin.treasury]: ['100'],
    },
  });
  const result = await run(
    ['--network', 'mainnet', '--to', coin.target, '--amount', '1', '--threshold', '2'],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DATA_API_URL: tatum.url, DOGEC_NETWORK: 'mainnet' },
  );
  await tatum.close();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ignoring 1 unconfirmed UTXO\(s\)/);
  assert.match(result.stdout, /holds 1\.00000000 DOGE in confirmed UTXOs, threshold 2\.00000000 DOGE/);
  assert.doesNotMatch(result.stdout, /holds 3\.00000000 DOGE/);
}

// A spent output must stop the run, not be counted as zero.
{
  const coin = addresses(NETWORKS.mainnet);
  const tatum = await startTatum({
    target: coin.target,
    utxos: { [coin.target]: [{ amount: '2', spent: true }], [coin.treasury]: ['100'] },
  });
  const result = await run(
    ['--network', 'mainnet', '--to', coin.target, '--amount', '1', '--threshold', '2'],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DATA_API_URL: tatum.url, DOGEC_NETWORK: 'mainnet' },
  );
  await tatum.close();
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /reports UTXO .* as spent/);
  assert.doesNotMatch(result.stdout, /nothing signed or broadcast/);
}

// A spent output beside a confirmed one must stop, not undercount the target.
{
  const coin = addresses(NETWORKS.mainnet);
  const tatum = await startTatum({
    target: coin.target,
    utxos: {
      [coin.target]: [{ amount: '2', height: 100 }, { amount: '3', spent: true }],
      [coin.treasury]: ['100'],
    },
  });
  const result = await run(
    ['--network', 'mainnet', '--to', coin.target, '--amount', '1', '--threshold', '2'],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DATA_API_URL: tatum.url, DOGEC_NETWORK: 'mainnet' },
  );
  await tatum.close();
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /reports UTXO .* as spent/);
  assert.doesNotMatch(result.stdout, /nothing signed or broadcast/);
}

// The confirmation step must stop before more than 100 per-output calls.
{
  const coin = addresses(NETWORKS.mainnet);
  const many = Array.from({ length: 101 }, (_, index) => ((index + 1) / 100).toFixed(2));
  const tatum = await startTatum({ target: coin.target, utxos: { [coin.target]: many } });
  const result = await run(
    ['--network', 'mainnet', '--to', coin.target, '--amount', '1', '--threshold', '100'],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DATA_API_URL: tatum.url, DOGEC_NETWORK: 'mainnet' },
  );
  await tatum.close();
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /more than 100 confirmation calls/);
  assert.doesNotMatch(result.stdout, /nothing signed or broadcast/);
}

// A mixed treasury must plan with the confirmed output, not the unconfirmed one.
{
  const coin = addresses(NETWORKS.mainnet);
  const tatum = await startTatum({
    target: coin.target,
    utxos: {
      [coin.treasury]: [{ amount: '12', height: 100 }, { amount: '50', height: -1 }],
    },
  });
  const result = await run(
    ['--network', 'mainnet', '--to', coin.target, '--amount', '10', '--threshold', '20'],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DATA_API_URL: tatum.url, DOGEC_NETWORK: 'mainnet' },
  );
  await tatum.close();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ignoring 1 unconfirmed UTXO\(s\)/);
  assert.match(result.stdout, /inputs\s+1 UTXO\(s\), 12\.00000000 DOGE in/);
  assert.doesNotMatch(result.stdout, /inputs\s+1 UTXO\(s\), 50\.00000000 DOGE in/);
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
  const tatum = await startTatum({ target: coin.target });
  const result = await run(
    ['--network', 'mainnet', '--to', coin.target, '--amount', '1', '--threshold', '2', '--max-per-refill', '2', '--total-budget', '2.5', '--audit', audit],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DATA_API_URL: tatum.url, DOGEC_NETWORK: 'mainnet', TATUM_BALANCE_UNIT: '' },
  );
  await tatum.close();
  rmSync(dir, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /DRY RUN - nothing signed or broadcast\. Plan:/);
  assert.match(result.stdout, /send\s+1\.00000000 DOGE -> D\w+ on mainnet/);
  assert.match(result.stdout, /inputs\s+1 UTXO\(s\)/);
  assert.match(result.stdout, /fee\s+\d+\.\d{8} DOGE/);
  assert.match(result.stdout, /caps\s+per-refill 2\.00000000 DOGE, budget 2\.50000000 DOGE/);
  assert.match(result.stdout, /ledger\s+1\.00000000 DOGE already sent on mainnet/);
  assert.match(result.stdout, /remaining 0\.50000000 DOGE of budget after this refill/);
  assert.equal(tatum.requests[0].path, '/v4/data/utxos');
  assert.equal(tatum.requests[0].address, coin.target);
  assert.equal(tatum.requests[1].path, '/v4/data/utxos');
  assert.equal(tatum.requests[1].address, coin.treasury);
  assert.equal(tatum.requests[2].path, '/v4/data/blockchains/utxo/info');
  assert.equal(tatum.requests.some((request) => request.path.includes('/balance')), false);
}

// The treasury floor check must use the confirmed UTXO total.
{
  const coin = addresses(NETWORKS.mainnet);
  const tatum = await startTatum({ target: coin.target, utxos: { [coin.treasury]: ['3'] } });
  const result = await run(
    ['--network', 'mainnet', '--to', coin.target, '--amount', '1', '--threshold', '2', '--min-treasury', '5'],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DATA_API_URL: tatum.url, DOGEC_NETWORK: 'mainnet' },
  );
  await tatum.close();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(tatum.requests.length, 3);
  assert.equal(tatum.requests[1].address, coin.treasury);
  assert.equal(tatum.requests[2].path, '/v4/data/blockchains/utxo/info');
  assert.match(result.stdout, /nothing signed or broadcast/);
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
  const tatum = await startTatum({ target: coin.target });
  const first = await run(args, { ...env, TATUM_DATA_API_URL: tatum.url });
  assert.equal(first.status, 0, first.stderr);

  writeFileSync(audit, '');
  const second = await run(args, { ...env, TATUM_DATA_API_URL: tatum.url });
  await tatum.close();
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
  const tatum = await startTatum({ target: coin.target });
  const result = await run(
    ['--network', 'mainnet', '--to', coin.target, '--amount', '1', '--threshold', '2', '--audit', audit],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DATA_API_URL: tatum.url, DOGEC_NETWORK: 'mainnet' },
  );
  await tatum.close();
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
  const tatum = await startTatum({ target: coin.target });
  const result = await run(
    ['--network', 'mainnet', '--to', coin.target, '--amount', '1', '--threshold', '2', '--total-budget', '2', '--audit', audit],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DATA_API_URL: tatum.url, DOGEC_NETWORK: 'mainnet' },
  );
  await tatum.close();
  rmSync(dir, { recursive: true, force: true });
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stdout, /REFUSING: cannot verify the mainnet budget/);
  assert.match(result.stdout, /unreadable line/);
  assert.doesNotMatch(result.stdout, /nothing signed or broadcast/);
}

// A missing API key must stop before a plan is printed.
{
  const coin = addresses(NETWORKS.mainnet);
  const tatum = await startTatum({ target: coin.target });
  const result = await run(
    ['--network', 'mainnet', '--to', coin.target, '--amount', '1', '--threshold', '2'],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DATA_API_URL: tatum.url, TATUM_API_KEY: '', DOGEC_NETWORK: 'mainnet' },
  );
  await tatum.close();
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /TATUM_API_KEY is not set/);
  assert.doesNotMatch(result.stdout, /nothing signed or broadcast/);
}

// A rejected key must not be echoed in the error.
{
  const coin = addresses(NETWORKS.mainnet);
  const tatum = await startTatum({ target: coin.target });
  const secret = 'wrong-secret-key-123';
  const result = await run(
    ['--network', 'mainnet', '--to', coin.target, '--amount', '1', '--threshold', '2'],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DATA_API_URL: tatum.url, TATUM_API_KEY: secret, DOGEC_NETWORK: 'mainnet' },
  );
  await tatum.close();
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /HTTP 401/);
  assert.match(result.stderr, /\[redacted\]/);
  assert.doesNotMatch(result.stderr, new RegExp(secret));
  assert.doesNotMatch(result.stdout, /nothing signed or broadcast/);
}

// A refill above --max-per-refill must be refused in live mode.
{
  const coin = addresses(NETWORKS.mainnet);
  const tatum = await startTatum({ target: coin.target });
  const result = await run(
    ['--network', 'mainnet', '--live', '--to', coin.target, '--amount', '10', '--threshold', '20', '--max-per-refill', '5', '--total-budget', '30'],
    {
      DOGEC_TREASURY_ADDRESS: coin.treasury,
      DOGEC_TREASURY_WIF: coin.treasuryWif,
      TATUM_DATA_API_URL: tatum.url,
      TATUM_DOGE_RPC_URL: tatum.rpcUrl,
      DOGEC_NETWORK: 'mainnet',
    },
  );
  await tatum.close();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /already above --max-per-refill/);
  assert.equal(tatum.rpcCalls.length, 0);
  assert.equal(tatum.state.broadcastRaw, null);
}

// A live run must refuse when the balance endpoint reports DOGE instead of
// smallest units. Two DOGE is 2 here, not the 200000000 the UTXOs sum to.
{
  const coin = addresses(NETWORKS.testnet);
  const dir = mkdtempSync(join(tmpdir(), 'doge-refill-balance-unit-test-'));
  const audit = join(dir, 'audit.jsonl');
  writeFileSync(audit, '');
  const tatum = await startTatum({
    target: coin.target,
    utxos: { [coin.target]: ['2'], [coin.treasury]: ['50'] },
    balance: { [coin.target]: '2' },
  });
  const result = await run(
    ['--network', 'testnet', '--live', '--to', coin.target, '--amount', '10', '--threshold', '20', '--max-per-refill', '20', '--total-budget', '30', '--audit', audit],
    {
      DOGEC_TREASURY_ADDRESS: coin.treasury,
      DOGEC_TREASURY_WIF: coin.treasuryWif,
      TATUM_DATA_API_URL: tatum.url,
      TATUM_DOGE_RPC_URL: tatum.rpcUrl,
      DOGEC_NETWORK: 'testnet',
    },
  );
  await tatum.close();
  rmSync(dir, { recursive: true, force: true });
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stdout, /REFUSING: .*balance endpoint and confirmed target UTXOs disagree/);
  assert.match(result.stdout, /endpoint 2 koinu \(2 smallest units\), UTXOs 200000000/);
  assert.match(result.stdout, /difference 199999998/);
  assert.equal(tatum.rpcCalls.length, 0);
  assert.equal(tatum.state.broadcastRaw, null);
  assert.equal(tatum.requests.some((request) => request.path === '/v4/data/utxos' && request.address === coin.treasury), false);
}

// A decimal balance cannot be compared safely with integer UTXO values.
{
  const coin = addresses(NETWORKS.testnet);
  const dir = mkdtempSync(join(tmpdir(), 'doge-refill-balance-decimal-test-'));
  const audit = join(dir, 'audit.jsonl');
  writeFileSync(audit, '');
  const tatum = await startTatum({
    target: coin.target,
    utxos: { [coin.target]: ['2'], [coin.treasury]: ['50'] },
    balance: { [coin.target]: '2.00000000' },
  });
  const result = await run(
    ['--network', 'testnet', '--live', '--to', coin.target, '--amount', '10', '--threshold', '20', '--max-per-refill', '20', '--total-budget', '30', '--audit', audit],
    {
      DOGEC_TREASURY_ADDRESS: coin.treasury,
      DOGEC_TREASURY_WIF: coin.treasuryWif,
      TATUM_DATA_API_URL: tatum.url,
      TATUM_DOGE_RPC_URL: tatum.rpcUrl,
      DOGEC_NETWORK: 'testnet',
    },
  );
  await tatum.close();
  rmSync(dir, { recursive: true, force: true });
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stdout, /REFUSING: .*whole number in koinu/);
  assert.equal(tatum.rpcCalls.length, 0);
  assert.equal(tatum.state.broadcastRaw, null);
  assert.equal(tatum.requests.some((request) => request.path === '/v4/data/utxos' && request.address === coin.treasury), false);
}

// Live mode must refuse before the network when the balance unit is not set.
{
  const coin = addresses(NETWORKS.testnet);
  const result = await run(
    ['--network', 'testnet', '--live', '--to', coin.target, '--amount', '10', '--threshold', '20', '--max-per-refill', '20', '--total-budget', '30'],
    {
      DOGEC_TREASURY_ADDRESS: coin.treasury,
      DOGEC_TREASURY_WIF: coin.treasuryWif,
      TATUM_DATA_API_URL: 'http://127.0.0.1:1',
      TATUM_DOGE_RPC_URL: 'http://127.0.0.1:1',
      TATUM_BALANCE_UNIT: '',
    },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /TATUM_BALANCE_UNIT/);
  assert.match(result.stderr, /koinu or doge/);
}

// An unknown balance unit must be refused before the network.
{
  const coin = addresses(NETWORKS.testnet);
  const result = await run(
    ['--network', 'testnet', '--live', '--to', coin.target, '--amount', '10', '--threshold', '20', '--max-per-refill', '20', '--total-budget', '30'],
    {
      DOGEC_TREASURY_ADDRESS: coin.treasury,
      DOGEC_TREASURY_WIF: coin.treasuryWif,
      TATUM_DATA_API_URL: 'http://127.0.0.1:1',
      TATUM_DOGE_RPC_URL: 'http://127.0.0.1:1',
      TATUM_BALANCE_UNIT: 'sats',
    },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /must be koinu or doge/);
}

// Live mode must refuse a rejected mempool transaction before broadcast.
{
  const coin = addresses(NETWORKS.testnet);
  const audit = join(mkdtempSync(join(tmpdir(), 'doge-refill-live-reject-test-')), 'audit.jsonl');
  writeFileSync(audit, '');
  const tatum = await startTatum({
    target: coin.target,
    utxos: { [coin.treasury]: ['50'] },
    rpc: { reject: 'bad-txns-inputs-missingorspent' },
  });
  const result = await run(
    ['--network', 'testnet', '--live', '--to', coin.target, '--amount', '10', '--threshold', '20', '--max-per-refill', '20', '--total-budget', '30', '--audit', audit],
    {
      DOGEC_TREASURY_ADDRESS: coin.treasury,
      DOGEC_TREASURY_WIF: coin.treasuryWif,
      TATUM_DATA_API_URL: tatum.url,
      TATUM_DOGE_RPC_URL: tatum.rpcUrl,
      DOGEC_NETWORK: 'testnet',
    },
  );
  await tatum.close();
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /node rejected the transaction/);
  assert.match(result.stderr, /bad-txns-inputs-missingorspent/);
  assert.equal(tatum.state.broadcastRaw, null);
  assert.deepEqual(tatum.rpcCalls.map((call) => call.method), ['estimatesmartfee', 'testmempoolaccept']);
}

// Live mode must refuse when the treasury cannot cover the amount and fee.
{
  const coin = addresses(NETWORKS.testnet);
  const dir = mkdtempSync(join(tmpdir(), 'doge-refill-live-low-test-'));
  const audit = join(dir, 'audit.jsonl');
  writeFileSync(audit, '');
  const tatum = await startTatum({
    target: coin.target,
    utxos: { [coin.treasury]: [{ amount: '50', height: -1 }] },
  });
  const result = await run(
    ['--network', 'testnet', '--live', '--to', coin.target, '--amount', '10', '--threshold', '20', '--max-per-refill', '20', '--total-budget', '30', '--fee-rate', '0.01', '--audit', audit],
    {
      DOGEC_TREASURY_ADDRESS: coin.treasury,
      DOGEC_TREASURY_WIF: coin.treasuryWif,
      TATUM_DATA_API_URL: tatum.url,
      TATUM_DOGE_RPC_URL: tatum.rpcUrl,
      DOGEC_NETWORK: 'testnet',
    },
  );
  await tatum.close();
  rmSync(dir, { recursive: true, force: true });
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stdout, /ignoring 1 unconfirmed UTXO\(s\)/);
  assert.match(result.stdout, /cannot cover 10\.00000000 DOGE plus fees/);
  assert.equal(tatum.rpcCalls.length, 0);
  assert.equal(tatum.state.broadcastRaw, null);
}

// A live run must sign locally and broadcast the exact transaction it verified.
{
  const coin = addresses(NETWORKS.testnet);
  const dir = mkdtempSync(join(tmpdir(), 'doge-refill-live-test-'));
  const audit = join(dir, 'audit.jsonl');
  writeFileSync(audit, '');
  const tatum = await startTatum({
    target: coin.target,
    utxos: { [coin.target]: ['2', '1', { amount: '5', height: -1 }], [coin.treasury]: ['50'] },
    rpc: { feeRate: 0.02 },
  });
  const result = await run(
    ['--network', 'testnet', '--live', '--to', coin.target, '--amount', '10', '--threshold', '20', '--max-per-refill', '20', '--total-budget', '30', '--audit', audit],
    {
      DOGEC_TREASURY_ADDRESS: coin.treasury,
      DOGEC_TREASURY_WIF: coin.treasuryWif,
      TATUM_DATA_API_URL: tatum.url,
      TATUM_DOGE_RPC_URL: tatum.rpcUrl,
      DOGEC_NETWORK: 'testnet',
    },
  );
  await tatum.close();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /mode LIVE/);
  assert.match(result.stdout, /balance endpoint matches 3\.00000000 DOGE in confirmed UTXOs/);
  assert.match(result.stdout, /broadcast [0-9a-f]{64}/);
  const balanceRequest = tatum.requests.find((request) => request.path === '/v4/data/blockchains/balance');
  assert.ok(balanceRequest, 'balance endpoint was not checked');
  assert.equal(balanceRequest.address, coin.target);
  assert.equal(balanceRequest.chain, 'doge-testnet');
  const treasuryUtxosIndex = tatum.requests.findIndex((request) => request.path === '/v4/data/utxos' && request.address === coin.treasury);
  assert.ok(tatum.requests.indexOf(balanceRequest) < treasuryUtxosIndex, 'balance check must run before treasury selection');
  assert.deepEqual(tatum.rpcCalls.map((call) => call.method), [
    'estimatesmartfee',
    'testmempoolaccept',
    'sendrawtransaction',
  ]);

  assert.ok(tatum.state.broadcastRaw);
  const tx = bitcoin.Transaction.fromHex(tatum.state.broadcastRaw);
  assert.equal(tx.ins.length, 1);
  assert.equal(tx.outs.length, 2);
  assert.equal(BigInt(tx.outs[0].value), 1_000_000_000n);
  assert.equal(bitcoin.address.fromOutputScript(tx.outs[0].script, NETWORKS.testnet), coin.target);
  assert.equal(bitcoin.address.fromOutputScript(tx.outs[1].script, NETWORKS.testnet), coin.treasury);

  const inputValue = 50n * 100_000_000n;
  const change = BigInt(tx.outs[1].value);
  const fee = inputValue - 1_000_000_000n - change;
  assert.ok(fee > 0n, `fee ${fee}`);
  assert.ok(change > 0n, `change ${change}`);

  const chunks = bitcoin.script.decompile(tx.ins[0].script);
  assert.equal(chunks?.length, 2);
  const decoded = bitcoin.script.signature.decode(chunks[0]);
  assert.equal(decoded.hashType, bitcoin.Transaction.SIGHASH_ALL);
  const treasuryScript = bitcoin.address.toOutputScript(coin.treasury, NETWORKS.testnet);
  const hash = tx.hashForSignature(0, treasuryScript, decoded.hashType);
  assert.equal(ecc.verify(hash, chunks[1], Buffer.from(decoded.signature)), true);
  assert.equal(tx.getId(), bitcoin.Transaction.fromHex(tatum.state.broadcastRaw).getId());

  const entries = readFileSync(audit, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].chain, 'dogecoin');
  assert.equal(entries[0].network, 'testnet');
  assert.equal(entries[0].from, coin.treasury);
  assert.equal(entries[0].to, coin.target);
  assert.equal(entries[0].amountSats, '1000000000');
  assert.equal(entries[0].balanceUnit, 'koinu');
  assert.equal(entries[0].txid, tx.getId());
  assert.equal(entries[0].status, 'submitted');
  rmSync(dir, { recursive: true, force: true });
}

// DOGE unit mode must read an integer DOGE balance as DOGE, not koinu.
{
  const coin = addresses(NETWORKS.testnet);
  const dir = mkdtempSync(join(tmpdir(), 'doge-refill-balance-doge-test-'));
  const audit = join(dir, 'audit.jsonl');
  writeFileSync(audit, '');
  const tatum = await startTatum({
    target: coin.target,
    utxos: { [coin.target]: ['2'], [coin.treasury]: ['50'] },
    balance: { [coin.target]: '2' },
    rpc: { feeRate: 0.02 },
  });
  const result = await run(
    ['--network', 'testnet', '--live', '--to', coin.target, '--amount', '10', '--threshold', '20', '--max-per-refill', '20', '--total-budget', '30', '--audit', audit],
    {
      DOGEC_TREASURY_ADDRESS: coin.treasury,
      DOGEC_TREASURY_WIF: coin.treasuryWif,
      TATUM_DATA_API_URL: tatum.url,
      TATUM_DOGE_RPC_URL: tatum.rpcUrl,
      DOGEC_NETWORK: 'testnet',
      TATUM_BALANCE_UNIT: 'doge',
    },
  );
  await tatum.close();
  rmSync(dir, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /balance endpoint matches 2\.00000000 DOGE in confirmed UTXOs \(doge balance\)/);
  assert.match(result.stdout, /broadcast [0-9a-f]{64}/);
  assert.ok(tatum.state.broadcastRaw);
}

// Live mode must require the treasury WIF before it touches the network.
{
  const coin = addresses(NETWORKS.mainnet);
  const result = await run(
    ['--network', 'mainnet', '--live', '--to', coin.target, '--amount', '1', '--max-per-refill', '2', '--total-budget', '3'],
    { DOGEC_TREASURY_ADDRESS: coin.treasury, TATUM_DATA_API_URL: 'http://127.0.0.1:1' },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /DOGEC_TREASURY_WIF is not set/);
}

// A WIF from another network must be refused.
{
  const main = addresses(NETWORKS.mainnet);
  const test = addresses(NETWORKS.testnet);
  const result = await run(
    ['--network', 'mainnet', '--live', '--to', main.target, '--amount', '1', '--max-per-refill', '2', '--total-budget', '3'],
    {
      DOGEC_TREASURY_ADDRESS: main.treasury,
      DOGEC_TREASURY_WIF: test.treasuryWif,
      TATUM_DATA_API_URL: 'http://127.0.0.1:1',
    },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /belongs to a different network/);
}

// A WIF for a different key must not match the configured treasury address.
{
  const coin = addresses(NETWORKS.mainnet);
  const other = ECPair.fromPrivateKey(Buffer.alloc(32, 3), { network: NETWORKS.mainnet });
  const result = await run(
    ['--network', 'mainnet', '--live', '--to', coin.target, '--amount', '1', '--max-per-refill', '2', '--total-budget', '3'],
    {
      DOGEC_TREASURY_ADDRESS: coin.treasury,
      DOGEC_TREASURY_WIF: other.toWIF(),
      TATUM_DATA_API_URL: 'http://127.0.0.1:1',
    },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /does not match treasury address/);
}

console.log('doge-refill tests ok');
