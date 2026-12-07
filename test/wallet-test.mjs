#!/usr/bin/env node
/**
 * Checks the public-only derivation mode of wallet.mjs.
 *
 * Uses the published BIP-84 test vector (a well-known public mnemonic, not a
 * secret) to prove that the account xpub and the receive-chain xpub produce the
 * same addresses, that the addresses match the specification, and that private
 * or malformed keys are refused.
 *
 * Run: npm run test:wallet
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { aclVerdict, currentUser, parseIcacls, readAcl } from '../windows-acl.mjs';
import {
  accountDescriptor,
  descriptorChecksum,
  descriptorChecksumOf,
  fingerprintHex,
  stripChecksum,
  withChecksum,
} from '../descriptor.mjs';
import { readPermissionVerdict } from '../file-permissions.mjs';
import { tmpdir } from 'node:os';
import { runDir } from './run-dir.mjs';
import { spendProof } from '../spend-check.mjs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HDKey } from '@scure/bip32';
import * as bitcoin from 'bitcoinjs-lib';
import { mnemonicToSeedSync } from 'bip39';
import { annotateFailure } from './annotate.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// BIP-84 test vector: mnemonic "abandon ... about", Bitcoin mainnet.
const VECTOR = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const EXPECTED_0 = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';
const EXPECTED_1 = 'bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g';
const EXPECTED_TESTNET_0 = 'tb1q6rz28mcfaxtmd6v789l9rrlrusdprr9pqcpvkl';
const EXPECTED_TESTNET_1 = 'tb1qd7spv5q28348xl4myc8zmh983w5jx32cjhkn97';

const root = HDKey.fromMasterSeed(mnemonicToSeedSync(VECTOR));
const account = root.derive("m/84'/0'/0'");
const accountXpub = account.publicExtendedKey;
const receiveXpub = account.deriveChild(0).publicExtendedKey;
const accountXprv = account.privateExtendedKey;
const shallowXpub = root.derive("m/84'").publicExtendedKey;

// Testnet uses its own version bytes, so the same seed serialises as a tpub.
const TESTNET_VERSIONS = { public: 0x043587cf, private: 0x04358394 };
const testnetRoot = HDKey.fromMasterSeed(mnemonicToSeedSync(VECTOR), TESTNET_VERSIONS);
const testnetAccount = testnetRoot.derive("m/84'/1'/0'");
const tpubAccount = testnetAccount.publicExtendedKey;
const tpubReceive = testnetAccount.deriveChild(0).publicExtendedKey;
const testnetXprv = testnetAccount.privateExtendedKey;

/**
 * Whether a phrase reaches an output, which it must not.
 *
 * The success message names the file it wrote - "Wrote
 * /tmp/wallet-out-.../backup.txt (0600: owner only)." - and the BIP-39 wordlist
 * contains `all`, `only`, `own`, `owner` and `wall`, every one of them inside
 * that sentence; the terminal variant adds `term` from `terminal.txt`. A single
 * word therefore collides with a message that leaked nothing, which is why this
 * looks for three consecutive words of the phrase: a 24-word phrase cannot put
 * three adjacent words into that message by accident, and a partial leak of
 * several words still fails.
 */
function phrasePrinted(output, phrase) {
  const words = phrase.split(' ').filter(Boolean);
  // Whitespace is flattened first: a phrase printed one word per line, or with
  // indentation, is still the phrase, and the benign message gains no new words
  // from collapsing its spaces.
  const flat = output.replace(/\s+/g, ' ');
  for (let i = 0; i + 3 <= words.length; i += 1) {
    if (flat.includes(words.slice(i, i + 3).join(' '))) return true;
  }
  return false;
}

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

// A successful --expect-file writes a timestamp, which must not land in the
// repository's own state file: every run is pointed at a scratch one instead.
const RUN_DIR = runDir('wallet-test');
const TEST_STATE = join(RUN_DIR, 'verify-state.json');
// A drill now appends to the treasury audit log as well, which must not be the
// repository's own: each run is pointed at a scratch log beside the state.
const TEST_AUDIT = join(RUN_DIR, 'audit.jsonl');

function runWallet(args, input = '', env = {}) {
  let full = args.includes('--verify-state') ? args : ['--verify-state', TEST_STATE, ...args];
  if (full.includes('--expect-file') && !full.includes('--audit')) full = ['--audit', TEST_AUDIT, ...full];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['wallet.mjs', ...full], {
      cwd: ROOT,
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (code) => resolve({ code, stdout, stderr, out: stdout + stderr }));
    child.stdin.end(input);
  });
}

// Runs the CLI with stdin pretending to be a terminal, which is what makes it
// ask for the passphrase. Raw mode is stubbed because the input is a pipe; the
// reader still walks the same code, and a terminal would only add the tty flag.
function runWalletPrompted(args, input = '', env = {}) {
  const script = [
    "Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });",
    'process.stdin.setRawMode = () => {};',
    `process.argv = ['node', 'wallet.mjs', ...${JSON.stringify(args)}];`,
    `await import(${JSON.stringify(WALLET_URL)});`,
  ].join('\n');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT,
      env: { ...process.env, BIP39_PASSPHRASE: '', BIP39_PASSPHRASE_FILE: '', ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (code) => resolve({ code, stdout, stderr, out: stdout + stderr }));
    child.stdin.end(input);
  });
}

// Address #0 of a phrase at a given passphrase, derived here rather than by the
// tool, so a wrong passphrase wiring shows up as a mismatch.
function addressFor(phrase, passphrase, index = 0) {
  const node = HDKey.fromMasterSeed(mnemonicToSeedSync(phrase, passphrase))
    .derive("m/84'/0'/0'")
    .deriveChild(0)
    .deriveChild(index);
  return bitcoin.payments.p2wpkh({ pubkey: Buffer.from(node.publicKey) }).address;
}

// Runs the CLI with stdout pretending to be a terminal. A real pty is not
// available from here, so the child redefines isTTY before importing the tool
// and supplies argv itself; everything after that is the real code path.
const WALLET_URL = new URL('../wallet.mjs', import.meta.url).href;
function runWalletOnTerminal(args, input = '') {
  const script = [
    "Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });",
    `process.argv = ['node', 'wallet.mjs', ...${JSON.stringify(args)}];`,
    `await import(${JSON.stringify(WALLET_URL)});`,
  ].join('\n');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (code) => resolve({ code, stdout, stderr, out: stdout + stderr }));
    child.stdin.end(input);
  });
}

console.log('== account xpub (m/84\'/0\'/0\') ==');
let run = await runWallet(['--xpub', accountXpub, '--count', '3']);
check('exits 0', run.code === 0, `exit ${run.code}: ${run.out.trim()}`);
check('address #0 matches the BIP-84 vector', run.out.includes(EXPECTED_0), run.out);
check('address #1 matches the BIP-84 vector', run.out.includes(EXPECTED_1), run.out);
check('prints three receive addresses', ['#0', '#1', '#2'].every((n) => run.out.includes(n)));
check('says it is watch-only', /watch-only/i.test(run.out), run.out);
check('prints no private key', !/xprv|private key:/i.test(run.out), run.out);

console.log("\n== receive-chain xpub (m/84'/0'/0'/0) ==");
run = await runWallet(['--xpub', receiveXpub, '--count', '2']);
check('exits 0', run.code === 0, `exit ${run.code}: ${run.out.trim()}`);
check('same address #0 as the account xpub', run.out.includes(EXPECTED_0), run.out);
check('same address #1 as the account xpub', run.out.includes(EXPECTED_1), run.out);

console.log("\n== testnet tpub (m/84'/1'/0') ==");
check('the test key serialises as a tpub', tpubAccount.startsWith('tpub'), tpubAccount.slice(0, 4));
run = await runWallet(['--xpub', tpubAccount, '--count', '2']);
check('exits 0', run.code === 0, `exit ${run.code}: ${run.out.trim()}`);
check('address #0 matches the BIP-84 testnet vector', run.out.includes(EXPECTED_TESTNET_0), run.out);
check('address #1 matches the BIP-84 testnet vector', run.out.includes(EXPECTED_TESTNET_1), run.out);
check('says Bitcoin testnet', /Bitcoin testnet/.test(run.out), run.out);
check('shows the testnet account path', /m\/84'\/1'\/0'/.test(run.out), run.out);
check('prints no private key', !/tprv|private key:/i.test(run.out), run.out);

run = await runWallet(['--xpub', tpubReceive, '--count', '2']);
check('receive-chain tpub gives the same addresses', run.code === 0 && run.out.includes(EXPECTED_TESTNET_0), run.out);

console.log('\n== refusals ==');
run = await runWallet(['--xpub', accountXprv]);
check('extended private key exits 1', run.code === 1, `exit ${run.code}`);

run = await runWallet(['--xpub', testnetXprv]);
check('testnet tprv exits 1', run.code === 1, `exit ${run.code}`);
check('testnet key is not echoed', !run.out.includes(testnetXprv), run.out);
check('error explains an xpub is needed', /xpub/i.test(run.out), run.out.trim());
check('error never echoes the private key', !run.out.includes(accountXprv), run.out);

run = await runWallet(['--xpub', 'xpub-not-a-real-key']);
check('malformed xpub exits 1', run.code === 1, `exit ${run.code}`);

run = await runWallet(['--xpub', shallowXpub]);
check('shallow (depth 2) xpub exits 1', run.code === 1, `exit ${run.code}`);
check('error names the supported depths', /depth/i.test(run.out), run.out.trim());

run = await runWallet(['--xpub', accountXpub, '--show-key']);
check('--xpub with --show-key exits 1', run.code === 1, `exit ${run.code}`);

run = await runWallet(['--xpub', accountXpub, '--restore']);
check('--xpub with --restore exits 1', run.code === 1, `exit ${run.code}`);

run = await runWallet(['--xpub', accountXpub, '--count', '0']);
check('count 0 exits 1', run.code === 1, `exit ${run.code}`);

run = await runWallet(['--xpub']);
check('--xpub without a value exits 1', run.code === 1, `exit ${run.code}`);

console.log('\n== phrase-only backup ==');
const gen = await runWallet(['--phrase-only']);
check('--phrase-only exits 0', gen.code === 0, `exit ${gen.code}: ${gen.stderr}`);
check(
  'stdout is exactly one line of 24 words',
  /^([a-z]+ ){23}[a-z]+\n$/.test(gen.stdout),
  JSON.stringify(gen.stdout),
);
// The whole point: the redirected file is a backup --restore accepts.
const roundTrip = await runWallet(['--restore'], gen.stdout);
check('the printed phrase restores from the same bytes', roundTrip.code === 0, `exit ${roundTrip.code}: ${roundTrip.out}`);
check('restore recognises all 24 words', /Restored from a 24-word BIP-39 seed phrase/.test(roundTrip.out), roundTrip.out);
check('restore prints the expected address #0', /#0\s+m\/84'\/0'\/0'\/0\/0\s+bc1q[0-9a-z]{38}/.test(roundTrip.out), roundTrip.out);

console.log('\n== phrase-only refusals ==');
run = await runWallet(['--phrase-only', '--restore'], VECTOR);
check('--phrase-only with --restore exits 1', run.code === 1, `exit ${run.code}`);
check('the refusal explains the conflict', /cannot be combined/.test(run.out), run.out.trim());

run = await runWallet(['--phrase-only', '--show-key']);
check('--phrase-only with --show-key exits 1', run.code === 1, `exit ${run.code}`);
check('the refusal prints no phrase', run.stdout === '', JSON.stringify(run.stdout));

run = await runWallet(['--phrase-only', '--xpub', accountXpub]);
check('--phrase-only with --xpub exits 1', run.code === 1, `exit ${run.code}`);

console.log('\n== writing a secret to a file instead of a redirect ==');
const secretDir = mkdtempSync(join(tmpdir(), 'wallet-out-'));
const phrasePath = join(secretDir, 'backup.txt');

run = await runWallet(['--phrase-only', '--out', phrasePath]);
check('--phrase-only --out exits 0', run.code === 0, `exit ${run.code}: ${run.out}`);
const written = readFileSync(phrasePath, 'utf8');
const writtenPhrase = written.trim();
check('it writes the 24 words', writtenPhrase.split(' ').length === 24, writtenPhrase);
check(
  'and no run of its words reaches its output',
  // Both streams: stderr goes to the same terminal, so a phrase printed there is
  // the leak this check is about. `out` is stdout followed by stderr.
  !phrasePrinted(run.out, writtenPhrase),
  run.out,
);
check('it says where it wrote', run.stdout.includes(phrasePath), run.stdout);

const mode = statSync(phrasePath).mode & 0o777;
if (process.platform === 'win32') {
  check(
    'on Windows it reports the owner-only ACLs it set',
    /owner-only ACLs: .*NT AUTHORITY\\SYSTEM/.test(run.stdout),
    run.stdout,
  );
} else {
  check('the file is created owner-only', mode === 0o600, mode.toString(8));
}

const restored = await runWallet(['--restore', '--count', '1'], writtenPhrase);
check(
  'the written phrase restores the wallet it came from',
  restored.out.includes(addressFor(writtenPhrase, '')),
  restored.out,
);

run = await runWallet(['--phrase-only', '--out', phrasePath]);
check('writing it again exits 1', run.code === 1, `exit ${run.code}`);
check('it refuses to overwrite', /already exists - --out never overwrites/.test(run.out), run.out.trim());
check('and the first file is untouched', readFileSync(phrasePath, 'utf8') === written);

const keyPath = join(secretDir, 'key.wif');
const printedKey = await runWallet(['--restore', '--show-key', '--count', '1'], VECTOR);
const printedWif = (printedKey.stdout.match(/^ {2}([KL5][1-9A-HJ-NP-Za-km-z]{50,51})$/m) ?? [])[1] ?? '';
run = await runWallet(['--restore', '--show-key', '--count', '1', '--out', keyPath], VECTOR);
check('--show-key --out exits 0', run.code === 0, `exit ${run.code}: ${run.out}`);
check('it writes the same WIF the report prints', readFileSync(keyPath, 'utf8').trim() === printedWif, printedWif);
check('and keeps the WIF out of its own output', !run.out.includes(printedWif), run.out);

run = await runWallet(['--out', join(secretDir, 'nowhere.txt')]);
check('--out alone exits 1', run.code === 1, `exit ${run.code}`);
check('and says what it needs', /needs one of them/.test(run.out), run.out.trim());

const terminalPath = join(secretDir, 'terminal.txt');
const onTerminal = await runWalletOnTerminal(['--phrase-only', '--out', terminalPath]);
check('a terminal accepts --phrase-only --out', onTerminal.code === 0, `exit ${onTerminal.code}: ${onTerminal.out}`);
const terminalPhrase = readFileSync(terminalPath, 'utf8').trim();
check(
  'because the phrase goes to the file, not the screen',
  !phrasePrinted(onTerminal.out, terminalPhrase),
  onTerminal.out,
);
// The leak assertion is only worth having if it fires on a leak and stays quiet
// on the message that names the file; both are cheap to check here.
console.log('\n== the phrase-leak assertion itself ==');
check('a printed phrase is reported', phrasePrinted(`phrase: ${writtenPhrase}\n`, writtenPhrase));
check(
  'a short run of its words is reported too',
  phrasePrinted(writtenPhrase.split(' ').slice(4, 7).join(' '), writtenPhrase),
  writtenPhrase.split(' ').slice(4, 7).join(' '),
);
check(
  'a phrase split across lines is reported',
  phrasePrinted(writtenPhrase.split(' ').slice(0, 3).join('\n'), writtenPhrase),
  'three words on three lines',
);
check(
  'but the written-file message is not',
  !phrasePrinted('Wrote /tmp/wallet-out-x/backup.txt (0600: owner only).', writtenPhrase),
);

rmSync(secretDir, { recursive: true, force: true });

console.log('\n== reading the phrase from a file ==');
// The decision is checked here for every platform, since this machine can only
// demonstrate one of them; the file itself follows.
const fileMode = (bits) => 0o100000 | bits; // what fstat reports: file type plus mode
const dirMode = (bits) => 0o040000 | bits; // likewise for a directory
const verdictFor = (fileBits, parentBits, allowLoose = false) =>
  readPermissionVerdict({
    path: 'seed.txt',
    mode: fileMode(fileBits),
    dirPath: '/keys',
    dirMode: dirMode(parentBits),
    platform: 'linux',
    allowLoose,
  });
let verdict = verdictFor(0o644, 0o700);
check('a world-readable phrase file is refused', verdict.ok === false, JSON.stringify(verdict));
check(
  'the refusal names the mode and both ways out',
  /mode 644/.test(verdict.reason) && /chmod 600/.test(verdict.reason) && /--allow-loose-permissions/.test(verdict.reason),
  verdict.reason,
);
check(
  'and points at the command that would have created it 0600',
  /--phrase-only --out/.test(verdict.reason),
  verdict.reason,
);
check(
  'and the path',
  verdict.reason.startsWith('seed.txt is readable'),
  verdict.reason,
);
check(
  'group-readable alone is enough to refuse',
  verdictFor(0o640, 0o700).ok === false && verdictFor(0o604, 0o700).ok === false,
);
check('0600 is accepted', verdictFor(0o600, 0o700).ok === true);
check('so is 0400, which is all a read needs', verdictFor(0o400, 0o700).ok === true);
check('the flag makes it a note, not a refusal', verdictFor(0o644, 0o700, true).ok === true);

// A 0600 file can still be swapped for one whose mode the attacker chose.
verdict = verdictFor(0o600, 0o777);
check('a 0600 file in a world-writable directory is refused', verdict.ok === false, JSON.stringify(verdict));
check(
  'the refusal is about replacement, naming the directory',
  /\/keys can be written by group or others \(mode 777\)/.test(verdict.reason) &&
    /seed\.txt can be replaced/.test(verdict.reason),
  verdict.reason,
);
check(
  'and says how to fix it or how to insist',
  /chmod 700 \/keys/.test(verdict.reason) && /--allow-loose-permissions/.test(verdict.reason),
  verdict.reason,
);
check('a group-writable directory is enough to refuse', verdictFor(0o600, 0o775).ok === false);
check(
  'a sticky world-writable directory is not: others cannot unlink your file',
  verdictFor(0o600, 0o1777).ok === true,
);
check('an ordinary 0755 directory is fine', verdictFor(0o600, 0o755).ok === true);
check('and the flag carries the directory case too', verdictFor(0o600, 0o777, true).ok === true);

// Windows has no modes, so its answer comes from the DACL. SYSTEM and
// Administrators can take ownership anyway; any other account is a stranger.
const icaclsSample = [
  'C:/keys/seed.txt NT AUTHORITY\\SYSTEM:(F)',
  '                                             BUILTIN\\Administrators:(F)',
  '                                             LAPTOP\\suzig:(F)',
  '',
  'Successfully processed 1 files; Failed processing 0 files',
].join('\r\n');
const aclEntries = parseIcacls(icaclsSample, 'C:/keys/seed.txt');
check(
  'icacls output parses to its principals',
  aclEntries.map((entry) => entry.principal).join('|') === 'NT AUTHORITY\\SYSTEM|BUILTIN\\Administrators|LAPTOP\\suzig',
  JSON.stringify(aclEntries),
);
check(
  'the owner, SYSTEM and Administrators are acceptable',
  aclVerdict({ path: 's', user: 'suzig', entries: aclEntries, allowLoose: false }).ok === true,
);
const withUsers = [...aclEntries, { principal: 'BUILTIN\\Users', rights: '(R)' }];
let aclCheck = aclVerdict({ path: 's', user: 'suzig', entries: withUsers, allowLoose: false });
check('any other principal is refused', aclCheck.ok === false, JSON.stringify(aclCheck));
check(
  'and the refusal names it with the command that fixes it',
  /BUILTIN\\Users/.test(aclCheck.reason) && /icacls .*\/inheritance:r/.test(aclCheck.reason),
  aclCheck.reason,
);
check(
  'Everyone is a stranger too',
  aclVerdict({ path: 's', user: 'suzig', entries: [{ principal: 'Everyone', rights: '(R)' }], allowLoose: false }).ok === false,
);
check('and the flag accepts one', aclVerdict({ path: 's', user: 'suzig', entries: withUsers, allowLoose: true }).ok === true);

const phraseDir = mkdtempSync(join(tmpdir(), 'wallet-phrase-file-'));
const phraseFile = join(phraseDir, 'seed.txt');
// 0600 explicitly rather than whatever the umask grants: these cases test the
// phrase, and a 0644 file would be refused before it was ever read.
writeFileSync(phraseFile, `${VECTOR}\n`, { mode: 0o600 });
run = await runWallet(['--restore', '--count', '1', '--phrase-file', phraseFile], '');
check('--phrase-file restores without stdin', run.code === 0 && run.out.includes(EXPECTED_0), `exit ${run.code}: ${run.out}`);
check('and prints nothing of the phrase itself', !run.out.includes(VECTOR), run.out);
if (process.platform === 'win32') {
  // The platform's answer to 0600 is a DACL naming this account (plus SYSTEM and
  // Administrators), and the check reads it rather than declining to look.
  const ownAcl = readAcl(phraseFile);
  check('the file ACL can be read', ownAcl.ok, JSON.stringify(ownAcl));
  check(
    'an ordinary file of this account passes',
    aclVerdict({ path: phraseFile, user: currentUser(), entries: ownAcl.entries, allowLoose: false }).ok === true,
    JSON.stringify(ownAcl),
  );
  check('and the run does not say it could not check', !/could not be (checked|read)/.test(run.out), run.out);

  // Grant a group the phrase file does not need, the Windows way of sharing it.
  const granted = execFileSync('icacls', [phraseFile, '/grant', 'BUILTIN\\Users:R'], { encoding: 'utf8' });
  check('icacls grants the group', /Successfully processed/.test(granted), granted);
  run = await runWallet(['--restore', '--count', '1', '--phrase-file', phraseFile], '');
  check('a file another principal can read exits 1', run.code === 1, `exit ${run.code}: ${run.out}`);
  check('and the refusal names the principal', /BUILTIN\\Users/.test(run.out), run.out.trim());
  run = await runWallet(['--restore', '--count', '1', '--phrase-file', phraseFile, '--allow-loose-permissions'], '');
  check('the flag reads it anyway', run.code === 0 && run.out.includes(EXPECTED_0), `exit ${run.code}: ${run.out}`);
  // Put the file back to how it was, so the cases below test what they name.
  execFileSync('icacls', [phraseFile, '/remove:g', 'BUILTIN\\Users'], { encoding: 'utf8' });
  check(
    'removing the group restores the owner-only verdict',
    aclVerdict({ path: phraseFile, user: currentUser(), entries: readAcl(phraseFile).entries, allowLoose: false }).ok === true,
    JSON.stringify(readAcl(phraseFile)),
  );

  // --out applies the DACL itself and reports what it actually set.
  const keyFile = join(mkdtempSync(join(tmpdir(), 'wallet-out-acl-')), 'key.wif');
  run = await runWallet(['--restore', '--show-key', '--out', keyFile], VECTOR);
  check('--out on Windows exits 0', run.code === 0, `exit ${run.code}: ${run.out}`);
  check(
    'and reports the owner-only ACLs it set, naming the account',
    new RegExp(`owner-only ACLs: .*${currentUser()}`).test(run.out),
    run.out.trim(),
  );
  const keyAcl = readAcl(keyFile);
  check(
    'with no other principal left on the file',
    keyAcl.ok && aclVerdict({ path: keyFile, user: currentUser(), entries: keyAcl.entries, allowLoose: false }).ok === true,
    JSON.stringify(keyAcl),
  );
} else {
  chmodSync(phraseFile, 0o644);
  run = await runWallet(['--restore', '--count', '1', '--phrase-file', phraseFile], '');
  check('a group-or-other readable file exits 1', run.code === 1, `exit ${run.code}: ${run.out}`);
  check('and says how to fix it', /chmod 600/.test(run.out), run.out.trim());
  check('naming --phrase-only --out as the way to a 0600 file', /--phrase-only --out/.test(run.out), run.out.trim());
  run = await runWallet(['--restore', '--count', '1', '--phrase-file', phraseFile, '--allow-loose-permissions'], '');
  check('the flag reads it anyway', run.code === 0 && run.out.includes(EXPECTED_0), `exit ${run.code}: ${run.out}`);
  // Put the mode back, so the cases below read the phrase instead of refusing it.
  chmodSync(phraseFile, 0o600);

  // The same 0600 file, in a directory someone else can write to.
  const openDir = join(phraseDir, 'open');
  mkdirSync(openDir);
  chmodSync(openDir, 0o777);
  writeFileSync(join(openDir, 'seed.txt'), `${VECTOR}\n`);
  chmodSync(join(openDir, 'seed.txt'), 0o600);
  run = await runWallet(['--restore', '--count', '1', '--phrase-file', join(openDir, 'seed.txt')], '');
  check('a 0600 file in a writable directory exits 1', run.code === 1, `exit ${run.code}: ${run.out}`);
  check('and names the directory that can be written', /can be written by group or others/.test(run.out), run.out.trim());
  run = await runWallet(
    ['--restore', '--count', '1', '--phrase-file', join(openDir, 'seed.txt'), '--allow-loose-permissions'],
    '',
  );
  check('the flag reads it there too', run.code === 0 && run.out.includes(EXPECTED_0), `exit ${run.code}: ${run.out}`);

  // The refusal must come before the bytes are read. A directory cannot be read at
  // all, so if the contents were read first this would report the read error
  // instead of the permissions, which is how the ordering used to be wrong.
  const looseDir = join(phraseDir, 'loose');
  mkdirSync(looseDir);
  chmodSync(looseDir, 0o755);
  run = await runWallet(['--restore', '--phrase-file', looseDir], '');
  check(
    'a refused path is never read into memory',
    /readable by group or others/.test(run.out) && !/EISDIR|illegal operation on a directory/i.test(run.out),
    run.out.trim(),
  );
}

// The Linux checks above left the file at 0644 to test the refusal; put it back
// to 0600 so the line-ending check below tests the phrase, not the mode.
if (process.platform !== 'win32') chmodSync(phraseFile, 0o600);
writeFileSync(phraseFile, `${VECTOR}\r\n`);
run = await runWallet(['--restore', '--count', '1', '--phrase-file', phraseFile], '');
check('a Windows line ending is not part of the phrase', run.code === 0 && run.out.includes(EXPECTED_0), run.out);

run = await runWallet(['--phrase-file', phraseFile], '');
check('--phrase-file without --restore exits 1', run.code === 1, `exit ${run.code}`);
check('and says it needs one', /needs --restore/.test(run.out), run.out.trim());

run = await runWallet(['--restore', '--allow-loose-permissions'], VECTOR);
check('--allow-loose-permissions alone exits 1', run.code === 1, `exit ${run.code}`);
check('and says what it applies to', /only relaxes the check on --phrase-file/.test(run.out), run.out.trim());

run = await runWallet(['--restore', '--phrase-file', join(phraseDir, 'missing.txt')], '');
check('a missing phrase file exits 1', run.code === 1, `exit ${run.code}`);
check('and names it', /cannot read --phrase-file .*missing\.txt/.test(run.out), run.out.trim());
rmSync(phraseDir, { recursive: true, force: true });

console.log('\n== proving the key can spend ==');
run = await runWallet(['--restore', '--spend-check'], VECTOR);
check('--restore --spend-check exits 0', run.code === 0, `exit ${run.code}: ${run.out}`);
check(
  'it says the key signed for address #0',
  run.out.includes(`Spend check: the key for #0 ${EXPECTED_0} signed a spend of it, and the signature verifies`),
  run.out,
);
check('and that nothing was broadcast', /discarded and nothing was broadcast/.test(run.out), run.out);
check(
  'no private key reaches that output',
  // A WIF is printed on its own indented line; an xpub contains runs that would
  // otherwise look like one.
  !/^\s+[KL5][1-9A-HJ-NP-Za-km-z]{50,51}$/m.test(run.out) && !/xprv/.test(run.out),
  run.out,
);

run = await runWallet(['--spend-check'], VECTOR);
check('without --restore it exits 1', run.code === 1, `exit ${run.code}`);
check('and says the check needs one', /needs --restore/.test(run.out), run.out.trim());

// The drill is the record check and the spend proof together.
run = await runWallet(['--restore', '--expect', EXPECTED_0, '--spend-check'], VECTOR);
check(
  'the drill runs both and exits 0',
  run.code === 0 && /Verified: the restored wallet matches/.test(run.out) && /Spend check:/.test(run.out),
  run.out,
);

// The module answers "no" rather than throwing, and the signature step is what
// makes the answer about spending rather than about deriving.
const derivation = (phrase) => HDKey.fromMasterSeed(mnemonicToSeedSync(phrase, '')).derive("m/84'/0'/0'").deriveChild(0).deriveChild(0);
const vectorChild = derivation(VECTOR);
const foreignChild = derivation('legal winner thank year wave sausage worth useful legal winner thank yellow');
const foreignAddress = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(foreignChild.publicKey), network: bitcoin.networks.bitcoin }).address;

let proof = spendProof({ child: vectorChild, address: EXPECTED_0, network: bitcoin.networks.bitcoin });
check('the key behind the address produces a proof', proof.ok === true, JSON.stringify(proof));

proof = spendProof({ child: foreignChild, address: EXPECTED_0, network: bitcoin.networks.bitcoin });
check('a key that does not control the address is refused', proof.ok === false, JSON.stringify(proof));
check(
  'and the reason names both addresses',
  (proof.reason ?? '').includes(EXPECTED_0) && (proof.reason ?? '').includes(foreignAddress),
  proof.reason,
);

// A signer claiming the right address while holding another key: the address
// check passes and only the signature check catches it.
proof = spendProof({
  child: { publicKey: vectorChild.publicKey, privateKey: foreignChild.privateKey },
  address: EXPECTED_0,
  network: bitcoin.networks.bitcoin,
});
check(
  'a signature from the wrong key fails verification',
  proof.ok === false && /does not verify/.test(proof.reason ?? ''),
  JSON.stringify(proof),
);

console.log('\n== the recovery runbook ==');
const recovery = readFileSync(join(ROOT, 'RECOVERY.md'), 'utf8');
check(
  'it states the derivation the tool uses',
  recovery.includes("m/84'/0'/0'/0") && recovery.includes("m/84'/0'/0'/1") && /coin type 0/.test(recovery),
  'RECOVERY.md',
);
check('it names the self-test phrase', recovery.includes(VECTOR), 'RECOVERY.md');
// The document's self-test table is a promise: it must match what this tool
// derives, or the check it offers is worthless.
check('the self-test receive address #0 matches', recovery.includes(`bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu`), 'RECOVERY.md');
check('the self-test receive address #1 matches', recovery.includes(EXPECTED_1), 'RECOVERY.md');
check('the self-test change address #0 matches', recovery.includes('bc1q8c6fshw2dlwun7ekn9qwf37cu2rn755upcp6el'), 'RECOVERY.md');
check(
  'and it needs nothing from this repo to be followed',
  !/wallet\.mjs --restore/.test(recovery.split('## Restore it in another wallet')[1] ?? ''),
  'RECOVERY.md',
);

console.log('\n== change chain ==');
// Derived here from the same seed with the same libraries, independently of the
// tool's own path, so a wrong chain constant shows up as a mismatch.
const accountNode = HDKey.fromMasterSeed(mnemonicToSeedSync(VECTOR)).derive("m/84'/0'/0'");
const changeNode = accountNode.deriveChild(1);
const changeAddressAt = (index) =>
  bitcoin.payments.p2wpkh({ pubkey: Buffer.from(changeNode.deriveChild(index).publicKey) }).address;

run = await runWallet(['--restore', '--count', '2'], VECTOR);
check(
  'the report shows a change chain',
  /Change addresses \(m\/84'\/0'\/0'\/1, never handed out\):/.test(run.out),
  run.out,
);
check('with the change path spelled out', /#0\s+m\/84'\/0'\/0'\/1\/0\s+bc1q/.test(run.out), run.out);
check(
  'and the addresses the chain derives',
  run.out.includes(changeAddressAt(0)) && run.out.includes(changeAddressAt(1)),
  run.out,
);
check('which are not the receive addresses', changeAddressAt(0) !== EXPECTED_0, changeAddressAt(0));

run = await runWallet(['--xpub', receiveXpub]);
check(
  'a receive-chain xpub says the change chain is out of reach',
  /Change addresses: unavailable from a receive-chain xpub/.test(run.out),
  run.out,
);

run = await runWallet(['--xpub', accountXpub, '--count', '1']);
check('an account xpub does derive it', run.out.includes(changeAddressAt(0)), run.out);

run = await runWallet(['--restore', '--expect', changeNode.publicExtendedKey], VECTOR);
check('the change-chain xpub verifies on its own', run.code === 0, `exit ${run.code}: ${run.out}`);
check('and is named as such', /matches --expect \(change-chain xpub\)/.test(run.out), run.out);

run = await runWallet(['--restore', '--expect', changeAddressAt(0)], VECTOR);
check('a change address verifies too', run.code === 0, `exit ${run.code}: ${run.out}`);
check('and is reported as a change address', /matches --expect \(change #0\)/.test(run.out), run.out);

console.log('\n== fingerprint record ==');
const fpDir = mkdtempSync(join(tmpdir(), 'wallet-fingerprint-'));
const fpPath = join(fpDir, 'wallet-fingerprint.txt');

run = await runWallet(['--restore', '--fingerprint', fpPath, '--count', '3'], VECTOR);
check('recording a fingerprint exits 0', run.code === 0, `exit ${run.code}: ${run.out}`);
check('it says the file is safe to commit', /safe to commit/.test(run.stderr), run.stderr.trim());
const fpText = readFileSync(fpPath, 'utf8');
check('the record holds the account xpub', fpText.includes(accountXpub), fpText.split('\n')[6]);
check('the record holds the receive-chain xpub', fpText.includes(receiveXpub), fpText.split('\n')[7]);
check('the record holds the change-chain xpub', fpText.includes(changeNode.publicExtendedKey), fpText);
check(
  'and it is labelled as such',
  /^change-chain-xpub: xpub/m.test(fpText),
  fpText,
);

const wrongChangePath = join(fpDir, 'change-swapped.txt');
writeFileSync(wrongChangePath, fpText.replace(/^change-chain-xpub: \S+$/m, `change-chain-xpub: ${receiveXpub}`));
run = await runWallet(['--restore', '--expect-file', wrongChangePath], VECTOR);
check('a record pinning the wrong change-chain xpub exits 3', run.code === 3, `exit ${run.code}`);
check('and names that field', /change-chain xpub/.test(run.out), run.out);
check('the record holds address #0', fpText.includes(EXPECTED_0), fpText);
check('the record holds address #1', fpText.includes(EXPECTED_1), fpText);
check('the record holds three addresses', (fpText.match(/^address #\d+: /gm) ?? []).length === 3, fpText);
const defaultPath = join(fpDir, 'default.txt');
run = await runWallet(['--restore', '--fingerprint', defaultPath], VECTOR);
const defaultText = readFileSync(defaultPath, 'utf8');
check(
  'without --count a record pins five addresses',
  (defaultText.match(/^address #\d+: /gm) ?? []).length === 5,
  String((defaultText.match(/^address #\d+: /gm) ?? []).length),
);
check(
  'and they are the vector addresses',
  defaultText.includes(EXPECTED_0) && defaultText.includes(EXPECTED_1),
  defaultText,
);

run = await runWallet(['--restore', '--expect-file', defaultPath], VECTOR);
check('a five-address record verifies all five', run.code === 0, `exit ${run.code}`);
check('and summarises the range', /addresses #0\.\.#4/.test(run.out), run.out);

run = await runWallet(['--xpub', accountXpub]);
check(
  'an xpub with no --count prints one address per chain',
  (run.stdout.match(/^ {2}#\d+ /gm) ?? []).length === 2,
  run.stdout,
);
check('the receive one is #0', run.stdout.includes(EXPECTED_0), run.stdout);

run = await runWallet([]);
check(
  'the report still prints one address per chain by default',
  (run.stdout.match(/^ {2}#\d+ /gm) ?? []).length === 2,
  run.stdout,
);

check('no phrase word reaches the record', !fpText.includes('abandon'), fpText);
check('no extended private key reaches the record', !/xprv|tprv/.test(fpText), fpText);
check('it documents how to check a backup', /--expect-file/.test(fpText), fpText);
check('it records its format version', /^fingerprint-version: 1$/m.test(fpText), fpText);
check("it records the derivation path", /^path: m\/84'\/0'\/0'$/m.test(fpText), fpText);
check('it records the coin type', /^coin: 0$/m.test(fpText), fpText);
check("it records the receive chain's path", /^receive-path: m\/84'\/0'\/0'\/0$/m.test(fpText), fpText);
check("it records the change chain's path", /^change-path: m\/84'\/0'\/0'\/1$/m.test(fpText), fpText);

// The point of those fields: a reader with no access to this tool can take the
// path from the record and land on the address in the same file.
const recordPath = (name) => (fpText.match(new RegExp(`^${name}: (.+)$`, 'm')) ?? [])[1];
const deriveAt = (path, index) => {
  const node = HDKey.fromMasterSeed(mnemonicToSeedSync(VECTOR, '')).derive(path).deriveChild(index);
  return bitcoin.payments.p2wpkh({ pubkey: Buffer.from(node.publicKey) }).address;
};
check(
  'the recorded receive path derives the recorded address #0',
  `address #0: ${deriveAt(recordPath('receive-path'), 0)}` === (fpText.match(/^address #0: .*$/m) ?? [])[0],
  fpText,
);
check(
  'and the change path derives the change address the report shows',
  deriveAt(recordPath('change-path'), 0) === changeAddressAt(0),
  `${deriveAt(recordPath('change-path'), 0)} vs ${changeAddressAt(0)}`,
);
check('it records that no 25th word was used', /^passphrase: none$/m.test(fpText), fpText);

console.log('\n== the record says which passphrase it needs ==');
const passPath = join(fpDir, 'with-passphrase.txt');
run = await runWallet(['--restore', '--fingerprint', passPath, '--count', '2'], VECTOR, {
  BIP39_PASSPHRASE: '25th word',
});
const passText = readFileSync(passPath, 'utf8');
check('a passphrase record says it is required', /^passphrase: required$/m.test(passText), passText);

run = await runWallet(['--restore', '--expect-file', passPath], VECTOR);
check('verifying it without the 25th word exits 3', run.code === 3, `exit ${run.code}`);
check(
  'the message names the passphrase, not the phrase',
  /made with a 25th word and none was supplied/.test(run.out),
  run.out,
);
check('and not the generic blame', !/phrase, the passphrase or the recorded value/.test(run.out), run.out);
check(
  'the failing check is shown as a comparison',
  /BIP-39 passphrase/.test(run.out) && /expected\s+required/.test(run.out) && /restored\s+none/.test(run.out),
  run.out,
);

run = await runWallet(['--restore', '--expect-file', passPath], VECTOR, { BIP39_PASSPHRASE: 'wrong word' });
check('a wrong 25th word still falls back to the generic blame', /phrase, the passphrase or the recorded value/.test(run.out), run.out);

run = await runWallet(['--restore', '--expect-file', fpPath], VECTOR, { BIP39_PASSPHRASE: 'unwanted' });
check('a 25th word against a no-passphrase record exits 3', run.code === 3, `exit ${run.code}`);
check('and says one was supplied anyway', /made without a 25th word but one was supplied/.test(run.out), run.out);

console.log('\n== a record for somewhere else ==');
const futurePath = join(fpDir, 'version-99.txt');
writeFileSync(futurePath, fpText.replace('fingerprint-version: 1', 'fingerprint-version: 99'));
run = await runWallet(['--restore', '--expect-file', futurePath], VECTOR);
check('an unknown version exits 1', run.code === 1, `exit ${run.code}`);
check('and names both versions', /version 99/.test(run.out) && /reads version 1/.test(run.out), run.out.trim());

const otherPath = join(fpDir, 'testnet-path.txt');
writeFileSync(otherPath, fpText.replace(/^path: .*$/m, "path: m/84'/1'/0'"));
run = await runWallet(['--restore', '--expect-file', otherPath], VECTOR);
check('a record for another path exits 3', run.code === 3, `exit ${run.code}`);
check(
  'and explains it is not this wallet',
  /that record covers m\/84'\/1'\/0' and this tool restores m\/84'\/0'\/0'/.test(run.out),
  run.out,
);

const legacyPath = join(fpDir, 'legacy.txt');
writeFileSync(
  legacyPath,
  fpText
    .split('\n')
    .filter((line) => !/^(fingerprint-version|path|passphrase):/.test(line))
    .join('\n'),
);
run = await runWallet(['--restore', '--expect-file', legacyPath], VECTOR);
check('a record without provenance still verifies', run.code === 0, `exit ${run.code}: ${run.out}`);
check(
  'and says only what it checked',
  /matches --expect-file .*\(account xpub, receive-chain xpub, change-chain xpub, account descriptor, addresses #0\.\.#2\)/.test(
    run.out,
  ),
  run.out,
);

run = await runWallet(['--restore', '--expect-file', fpPath], VECTOR);
check('a matching record verifies', run.code === 0, `exit ${run.code}: ${run.out}`);
check(
  'and lists what it checked',
  /matches --expect-file .*\(derivation path, BIP-39 passphrase, account xpub, receive-chain xpub, change-chain xpub, account descriptor, addresses #0\.\.#2\)/.test(
    run.out,
  ),
  run.out,
);

run = await runWallet(['--restore', '--expect-file', fpPath], VECTOR, { BIP39_PASSPHRASE: 'wrong' });
check('the wrong passphrase against a record exits 3', run.code === 3, `exit ${run.code}`);

run = await runWallet(
  ['--restore', '--expect-file', fpPath],
  'legal winner thank year wave sausage worth useful legal winner thank yellow',
);
check('a different wallet against a record exits 3', run.code === 3, `exit ${run.code}`);

const tamperedPath = join(fpDir, 'tampered.txt');
writeFileSync(tamperedPath, fpText.replace(/^address #2: \S+$/m, `address #2: ${EXPECTED_0}`));
run = await runWallet(['--restore', '--expect-file', tamperedPath], VECTOR);
check('a tampered address exits 3', run.code === 3, `exit ${run.code}`);
check('and names the field', /address #2/.test(run.out), run.out.trim());

const xpubOnlyPath = join(fpDir, 'xpub-only.txt');
writeFileSync(
  xpubOnlyPath,
  fpText
    .split('\n')
    .filter((line) => line.startsWith('account-xpub:') || line.startsWith('receive-chain-xpub:'))
    .join('\n'),
);
run = await runWallet(['--restore', '--expect-file', xpubOnlyPath], VECTOR);
check('a trimmed record still verifies what it keeps', run.code === 0, `exit ${run.code}: ${run.out}`);
check('and says only that', /\(account xpub, receive-chain xpub\)/.test(run.out), run.out);

run = await runWallet(['--fingerprint', join(fpDir, 'generated.txt')]);
check(
  'a generated wallet can be recorded too',
  run.code === 0 && readFileSync(join(fpDir, 'generated.txt'), 'utf8').includes('account-xpub:'),
  `exit ${run.code}`,
);

run = await runWallet(['--restore', '--expect-file', join(fpDir, 'missing.txt')], VECTOR);
check('a missing record exits 1', run.code === 1, `exit ${run.code}`);
check('and says it cannot be read', /cannot read --expect-file/.test(run.out), run.out.trim());

writeFileSync(join(fpDir, 'junk.txt'), 'hello there\n');
run = await runWallet(['--restore', '--expect-file', join(fpDir, 'junk.txt')], VECTOR);
check('a file that is not a record exits 1', run.code === 1, `exit ${run.code}`);
check('and says so', /is not a wallet fingerprint/.test(run.out), run.out.trim());

run = await runWallet(['--expect-file', fpPath], VECTOR);
check('--expect-file without --restore exits 1', run.code === 1, `exit ${run.code}`);

run = await runWallet(['--restore', '--expect', accountXpub, '--expect-file', fpPath], VECTOR);
check('--expect and --expect-file cannot be combined', run.code === 1, `exit ${run.code}`);

run = await runWallet(['--xpub', receiveXpub, '--fingerprint', join(fpDir, 'x.txt')]);
check('--fingerprint with --xpub exits 1', run.code === 1, `exit ${run.code}`);

run = await runWallet(['--phrase-only', '--fingerprint', join(fpDir, 'y.txt')]);
check('--phrase-only with --fingerprint exits 1', run.code === 1, `exit ${run.code}`);

rmSync(fpDir, { recursive: true, force: true });

console.log('\n== a report is not a phrase ==');
const report = await runWallet([]);
run = await runWallet(['--restore'], report.stdout);
check('feeding the whole report exits 1', run.code === 1, `exit ${run.code}`);
check('it names the input as the report', /full report from wallet\.mjs/.test(run.out), run.out.trim());
check('it says the phrase is the 24-word line inside it', /24-word line inside it/.test(run.out), run.out.trim());
check('it points at --phrase-only --out', /--phrase-only --out seed\.txt/.test(run.out), run.out.trim());
check('the generic phrase error is not used', !/not a valid BIP-39 seed phrase/.test(run.out), run.out.trim());

const phraseLine = (report.stdout.match(/^ {2}([a-z]+ ){23}[a-z]+$/m) ?? [''])[0].trim();
run = await runWallet(['--restore'], phraseLine);
check('the line it points at does restore', run.code === 0, `exit ${run.code}: ${run.out.trim().slice(0, 80)}`);

run = await runWallet(['--restore'], 'hello darkness my old friend');
check('a plain bad phrase keeps the generic error', run.code === 1, `exit ${run.code}`);
check('and is not mistaken for a report', /not a valid BIP-39 seed phrase/.test(run.out), run.out.trim());

console.log('\n== secrets refuse a terminal ==');
run = await runWalletOnTerminal(['--phrase-only']);
check('--phrase-only on a terminal exits 1', run.code === 1, `exit ${run.code}`);
check('it names the command that writes a 0600 file', /--phrase-only --out seed\.txt/.test(run.out), run.out.trim());
check('and no phrase reaches stdout', run.stdout.trim() === '', JSON.stringify(run.stdout));

run = await runWalletOnTerminal(['--restore', '--show-key'], VECTOR);
check('--show-key on a terminal exits 1', run.code === 1, `exit ${run.code}`);
check('it offers the override', /--allow-tty/.test(run.out), run.out.trim());
check('nothing at all was printed first', run.stdout.trim() === '', JSON.stringify(run.stdout));

run = await runWalletOnTerminal(['--restore', '--show-key', '--allow-tty'], VECTOR);
check('--allow-tty presses past the refusal', run.code === 0, `exit ${run.code}: ${run.out}`);
check('the private key is then printed', /Private key \(WIF\) for #0/.test(run.stdout), run.stdout);

run = await runWallet(['--restore', '--show-key'], VECTOR);
check('--show-key into a pipe needs no override', run.code === 0, `exit ${run.code}`);
check('and prints the key', /Private key \(WIF\) for #0/.test(run.stdout), run.stdout);

console.log('\n== --expect verification ==');
// Address #2 of the vector, taken from the tool's own listing so the test does
// not need a second derivation path.
const listing = await runWallet(['--xpub', receiveXpub, '--count', '3']);
const vectorAddress2 = (listing.out.match(/#2\s+\S+\s+(\S+)/) ?? [])[1];

run = await runWallet(['--restore', '--expect', accountXpub], VECTOR);
check('a matching account xpub exits 0', run.code === 0, `exit ${run.code}: ${run.out}`);
check('and names what matched', /matches --expect \(account xpub\)/.test(run.out), run.out);

run = await runWallet(['--restore', '--expect', receiveXpub], VECTOR);
check('a matching receive-chain xpub exits 0', run.code === 0, `exit ${run.code}`);
check('and distinguishes the depth', /matches --expect \(receive-chain xpub\)/.test(run.out), run.out);

run = await runWallet(['--restore', '--expect', EXPECTED_0], VECTOR);
check('a matching address #0 exits 0', run.code === 0, `exit ${run.code}`);
check('and names the index', /matches --expect \(address #0\)/.test(run.out), run.out);

run = await runWallet(['--restore', '--count', '3', '--expect', vectorAddress2], VECTOR);
check('an address inside --count matches', run.code === 0, `exit ${run.code}: ${run.out}`);
check('and is reported by index', /matches --expect \(address #2\)/.test(run.out), run.out);

// The default window is the same five a fingerprint records, so an address out
// of a record needs no extra flag to verify.
const four = await runWallet(['--xpub', receiveXpub, '--count', '4']);
const vectorAddress3 = (four.out.match(/#3\s+\S+\s+(\S+)/) ?? [])[1];
run = await runWallet(['--restore', '--expect', vectorAddress3], VECTOR);
check('by default a bare address is found at #3', run.code === 0, `exit ${run.code}: ${run.out}`);
check('and says which index matched', /matches --expect \(address #3\)/.test(run.out), run.out);

console.log('\n== --expect catches the wrong wallet ==');
run = await runWallet(['--restore', '--count', '2', '--expect', vectorAddress2], VECTOR);
check('an address outside an explicit --count exits 3', run.code === 3, `exit ${run.code}`);
check(
  'the mismatch shows both sides',
  /expected\s+bc1q/.test(run.out) && /restored\s+no match on either chain in #0\.\.#1/.test(run.out),
  run.out,
);

const missingAddress = `${vectorAddress2.slice(0, -1)}${vectorAddress2.endsWith('z') ? 'q' : 'z'}`;
run = await runWallet(['--restore', '--expect', missingAddress], VECTOR);
check('an address in no slot of the default window exits 3', run.code === 3, `exit ${run.code}`);
check(
  'and says where it looked, with #0 as the sample',
  /restored\s+no match on either chain in #0\.\.#4; #0 is bc1q[0-9a-z]{38}$/m.test(run.out),
  run.out,
);

run = await runWallet(['--restore', '--expect', accountXpub], VECTOR, { BIP39_PASSPHRASE: 'wrong' });
check('right phrase, wrong passphrase exits 3', run.code === 3, `exit ${run.code}`);
check('it says not to fund the wallet', /do not fund this wallet/.test(run.out), run.out.trim());

const otherPhrase = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
run = await runWallet(['--restore', '--expect', accountXpub], otherPhrase);
check('a different valid phrase exits 3', run.code === 3, `exit ${run.code}`);
check(
  'the expected and derived xpubs are both shown',
  /expected\s+xpub/.test(run.out) && /restored\s+account xpub xpub/.test(run.out),
  run.out,
);

run = await runWallet(['--restore', '--expect', tpubAccount], VECTOR);
check('a testnet tpub never matches a mainnet restore', run.code === 3, `exit ${run.code}`);
check('the message names the network, not the phrase', /testnet and this wallet restores mainnet only/.test(run.out), run.out.trim());
check('and does not blame the passphrase', !/passphrase or the recorded value/.test(run.out), run.out.trim());

run = await runWallet(['--restore', '--expect', EXPECTED_TESTNET_0], VECTOR);
check('a testnet address never matches either', run.code === 3, `exit ${run.code}`);
check('and is explained the same way', /testnet and this wallet restores mainnet only/.test(run.out), run.out.trim());

run = await runWallet(['--restore', '--expect', accountXpub], VECTOR, { BIP39_PASSPHRASE: 'wrong' });
check('a genuinely wrong passphrase still blames the passphrase', /passphrase or the recorded value is wrong/.test(run.out), run.out.trim());

console.log('\n== the 25th word without the environment ==');
const passDir = mkdtempSync(join(tmpdir(), 'wallet-passphrase-'));
const withNewline = join(passDir, 'pass-newline.txt');
const bare = join(passDir, 'pass-bare.txt');
const crlf = join(passDir, 'pass-crlf.txt');
writeFileSync(withNewline, 'x\n');
writeFileSync(bare, 'x');
writeFileSync(crlf, 'x\r\n');

const addressLines = (out) => (out.match(/^ {2}#\d .*$/gm) ?? []).join('|');

run = await runWallet(['--restore', '--count', '2'], VECTOR, { BIP39_PASSPHRASE: 'x' });
const envAddresses = addressLines(run.out);
check('the variable still restores a passphrased wallet', envAddresses.includes('bc1q') && run.code === 0, run.out);

run = await runWallet(['--restore', '--count', '2', '--passphrase-file', withNewline], VECTOR, {
  BIP39_PASSPHRASE: '',
});
check('a file restores the same wallet as the variable', addressLines(run.out) === envAddresses, run.out);

run = await runWallet(['--restore', '--count', '2', '--passphrase-file', bare], VECTOR, { BIP39_PASSPHRASE: '' });
check('and the file needs no final newline', addressLines(run.out) === envAddresses, run.out);

run = await runWallet(['--restore', '--count', '2', '--passphrase-file', crlf], VECTOR, { BIP39_PASSPHRASE: '' });
check('and a Windows line ending is not part of the word', addressLines(run.out) === envAddresses, run.out);

run = await runWallet(['--restore', '--count', '2'], VECTOR, {
  BIP39_PASSPHRASE: '',
  BIP39_PASSPHRASE_FILE: withNewline,
});
check('BIP39_PASSPHRASE_FILE names a file too', addressLines(run.out) === envAddresses, run.out);

run = await runWallet(['--restore', '--count', '2'], VECTOR, { BIP39_PASSPHRASE: '' });
check('with none of the three, the addresses are the unpassphrased ones', run.out.includes(EXPECTED_0), run.out);

run = await runWallet(['--restore', '--passphrase-file', join(passDir, 'missing.txt')], VECTOR);
check('a missing passphrase file exits 1', run.code === 1, `exit ${run.code}`);
check('and names the file', /cannot read the passphrase file .*missing\.txt/.test(run.out), run.out.trim());

console.log('\n== reading the passphrase from the terminal ==');
// Deliberately not a BIP-39 word. The phrase below is freshly generated, so a
// passphrase that is itself in the wordlist (`secret`, say) made the
// not-echoed check fail whenever the seed happened to contain it - about one
// run in 86 - while nothing had been echoed.
const typedPassphrase = 'prompt-passphrase-42';
run = await runWalletPrompted(['--count', '1'], `${typedPassphrase}\r`);
check('the prompt exits 0', run.code === 0, `exit ${run.code}: ${run.out}`);
check('it asks without saying what is typed', /BIP-39 passphrase \(empty for none\): /.test(run.out), run.out);
check('the passphrase is not echoed', !run.out.includes(typedPassphrase), run.out);

const promptedPhrase = (run.stdout.match(/^ {2}((?:[a-z]+ ){23}[a-z]+)$/m) ?? [])[1] ?? '';
const promptedAddress = (run.stdout.match(/^ {2}#0 .*(bc1q[0-9a-z]+)$/m) ?? [])[1] ?? '';
check('it generated a phrase', promptedPhrase.split(' ').length === 24, run.out);
check(
  'the typed word is the passphrase it used',
  promptedAddress === addressFor(promptedPhrase, typedPassphrase),
  `printed ${promptedAddress} vs derived ${addressFor(promptedPhrase, typedPassphrase)}`,
);

run = await runWalletPrompted(['--count', '1'], '\r');
const emptyPhrase = (run.stdout.match(/^ {2}((?:[a-z]+ ){23}[a-z]+)$/m) ?? [])[1] ?? '';
const emptyAddress = (run.stdout.match(/^ {2}#0 .*(bc1q[0-9a-z]+)$/m) ?? [])[1] ?? '';
check('an empty answer means no passphrase', emptyAddress === addressFor(emptyPhrase, ''), run.out);

run = await runWalletPrompted(['--count', '1'], '\r', { BIP39_PASSPHRASE: 'x' });
check('a variable in the environment suppresses the prompt', !/BIP-39 passphrase \(empty/.test(run.out), run.out);
check('and says where it came from', /BIP39_PASSPHRASE comes from the environment/.test(run.out), run.out);

run = await runWalletPrompted(['--count', '1'], '\r');
check('with the prompt in use there is no environment note', !/comes from the environment/.test(run.out), run.out);
rmSync(passDir, { recursive: true, force: true });

console.log('\n== the account descriptor ==');
// The published BIP-380 vector: if the checksum drifts, every record written from
// now on is wrong, so this is pinned rather than recomputed here.
check('the BIP-380 checksum vector holds', descriptorChecksum('raw(deadbeef)') === '89f8spxm', descriptorChecksum('raw(deadbeef)'));
check('one changed character breaks it', descriptorChecksum('raw(deedbeef)') !== '89f8spxm');
check('withChecksum is the text plus its checksum', withChecksum('raw(deadbeef)') === 'raw(deadbeef)#89f8spxm');
check('stripChecksum drops it', stripChecksum('raw(deadbeef)#89f8spxm') === 'raw(deadbeef)');
check(
  'a character outside the set is refused',
  (() => {
    try {
      descriptorChecksum('raw(\u00dc)');
      return false;
    } catch {
      return true;
    }
  })(),
);
const sampleDescriptor = accountDescriptor({ accountXpub: 'xpubSAMPLEKEY', origin: '73c5da0a/84h/0h/0h' });
check(
  'a descriptor names the script type, the origin and both chains',
  /^wpkh\(\[73c5da0a\/84h\/0h\/0h\]xpubSAMPLEKEY\/<0;1>\/\*\)#[0-9a-z]{8}$/.test(sampleDescriptor),
  sampleDescriptor,
);
check(
  'and carries a checksum that verifies',
  descriptorChecksum(stripChecksum(sampleDescriptor)) === descriptorChecksumOf(sampleDescriptor),
  sampleDescriptor,
);
// The BIP-380 vector above contains none of <, > or ;, so a published example of
// the bracketed form pins those charset entries too. Without the brackets no
// descriptor parser reads a multipath step at all.
const bracketedExample =
  'wpkh([73c5da0a/84h/0h/0h]xpub6CatWdiZiodmUeTDp8LT5or8nmbKNcuyvz7WyksVFkKB4RHwCD3XyuvPEbvqAQY3rAPshWcMLoP2fMFMKHPJ4ZeZXYVUhLv1VMrjPC7PW6V/<0;1>/*)';
check(
  'a bracketed multipath descriptor checksums as written elsewhere',
  descriptorChecksum(bracketedExample) === 'qf45pmyh',
  descriptorChecksum(bracketedExample),
);
check(
  'without an origin it is still a descriptor',
  /^wpkh\(xpubSAMPLEKEY\/<0;1>\/\*\)#[0-9a-z]{8}$/.test(accountDescriptor({ accountXpub: 'xpubSAMPLEKEY', origin: null })),
  accountDescriptor({ accountXpub: 'xpubSAMPLEKEY', origin: null }),
);

console.log('\n== the check leaves a timestamp for the watchdog ==');
// Run in a scratch directory so the state file does not land in the repository.
const verifyDir = mkdtempSync(join(tmpdir(), 'wallet-verify-'));
const statePath = join(verifyDir, 'verify-state.json');
const localRecord = join(verifyDir, 'record.txt');
await runWallet(['--restore', '--fingerprint', localRecord, '--count', '2'], VECTOR);

run = await runWallet(['--restore', '--expect-file', localRecord, '--verify-state', statePath], VECTOR);
check('a successful check exits 0', run.code === 0, `exit ${run.code}: ${run.out}`);
check('and writes the state file', existsSync(statePath), verifyDir);

// The record says which script its addresses use, which is what a wallet
// importing the xpub would otherwise have to guess.
const descriptorLineOf = (path) =>
  readFileSync(path, 'utf8')
    .split('\n')
    .find((line) => line.startsWith('descriptor: '))
    .slice('descriptor: '.length);
const recordDescriptor = descriptorLineOf(localRecord);
check(
  'the record carries a BIP-380 descriptor for the account',
  /^wpkh\(\[[0-9a-f]{8}\/84h\/0h\/0h\]xpub[1-9A-HJ-NP-Za-km-z]+\/<0;1>\/\*\)#[0-9a-z]{8}$/.test(recordDescriptor),
  recordDescriptor,
);
check(
  'whose checksum verifies',
  descriptorChecksum(stripChecksum(recordDescriptor)) === descriptorChecksumOf(recordDescriptor),
  recordDescriptor,
);
// The origin fingerprint is derived here from the phrase, not read from the tool.
const masterOfVector = HDKey.fromMasterSeed(mnemonicToSeedSync(VECTOR, ''));
check(
  'and whose origin is this phrase’s master fingerprint',
  recordDescriptor.includes(`[${fingerprintHex(masterOfVector)}/84h/0h/0h]`),
  `${fingerprintHex(masterOfVector)} in ${recordDescriptor}`,
);

const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
check(
  'with a timestamp that is now',
  Number.isFinite(Date.parse(state.verifiedAt)) && Math.abs(Date.now() - Date.parse(state.verifiedAt)) < 60_000,
  JSON.stringify(state),
);
check('and the record it verified', state.record === localRecord, JSON.stringify(state));
// Hashed here rather than by the tool, so a hash of the wrong bytes shows up.
const recordDigestOf = (path) => `sha256:${createHash('sha256').update(readFileSync(path, 'utf8')).digest('hex')}`;
check('and the hash of the record it verified', state.recordHash === recordDigestOf(localRecord), JSON.stringify(state));
check(
  'the record path is absolute, so a later run from another directory finds it',
  isAbsolute(state.record),
  state.record,
);
check('it says where it recorded it', run.out.includes(`Recorded in ${statePath}`), run.out);

const failedState = join(verifyDir, 'failed-state.json');
run = await runWallet(['--restore', '--expect', EXPECTED_TESTNET_0, '--verify-state', failedState], VECTOR);
check('a failed check exits 3', run.code === 3, `exit ${run.code}`);
check('and leaves no timestamp behind', !existsSync(failedState), failedState);

const planted = JSON.stringify({ verifiedAt: '2020-01-01T00:00:00.000Z', record: 'older' });
writeFileSync(statePath, planted);
run = await runWallet(['--restore', '--expect', accountXpub, '--verify-state', statePath], VECTOR);
check('a bare --expect does not touch the state file', readFileSync(statePath, 'utf8') === planted, readFileSync(statePath, 'utf8'));

// Editing the record makes that green light stale; running the drill again pins
// the contents that were actually checked.
const beforeRepin = JSON.parse(readFileSync(statePath, 'utf8')).recordHash;
appendFileSync(localRecord, '# a note added after the check\n');
run = await runWallet(['--restore', '--expect-file', localRecord, '--verify-state', statePath], VECTOR);
check('checking the edited record again still exits 0', run.code === 0, `exit ${run.code}: ${run.out}`);
const repinned = JSON.parse(readFileSync(statePath, 'utf8')).recordHash;
check('and pins its new contents', repinned !== beforeRepin && repinned === recordDigestOf(localRecord), repinned);

// A restore into another wallet could still differ by guessed script type, so a
// descriptor disagreement is a refusal even when every xpub and address matches.
const rewriteDescriptor = (mutate) => {
  const text = readFileSync(localRecord, 'utf8');
  return text.replace(/^descriptor: .*$/m, (line) => `descriptor: ${mutate(line.slice('descriptor: '.length))}`);
};

const shRecord = join(verifyDir, 'sh-record.txt');
writeFileSync(shRecord, rewriteDescriptor((descriptor) => withChecksum(`sh(${stripChecksum(descriptor)})`)));
run = await runWallet(['--restore', '--expect-file', shRecord, '--verify-state', join(verifyDir, 'sh.json')], VECTOR);
check('a different script type exits 3', run.code === 3, `exit ${run.code}: ${run.out}`);
check('and the descriptor is the reason', /account descriptor/.test(run.out) && /script type/.test(run.out), run.out);
check('while every other comparison still passed', !/account xpub.*does not match/is.test(run.out), run.out);

const staleRecord = join(verifyDir, 'stale-descriptor.txt');
writeFileSync(
  staleRecord,
  rewriteDescriptor((descriptor) => `${stripChecksum(descriptor).replace('<0;1>', '<0;2>')}#${descriptorChecksumOf(descriptor)}`),
);
run = await runWallet(['--restore', '--expect-file', staleRecord, '--verify-state', join(verifyDir, 'stale.json')], VECTOR);
check('a descriptor edited after its checksum exits 3', run.code === 3, `exit ${run.code}: ${run.out}`);
check('and says the checksum no longer matches', /checksum does not match/.test(run.out), run.out);

// A record written while the line used a bare 0;1: the same account, in a
// spelling no descriptor parser reads, so it is refused for that reason.
const bareRecord = join(verifyDir, 'bare-multipath.txt');
writeFileSync(
  bareRecord,
  rewriteDescriptor((descriptor) => withChecksum(stripChecksum(descriptor).replace('/<0;1>/*', '/0;1/*'))),
);
run = await runWallet(['--restore', '--expect-file', bareRecord, '--verify-state', join(verifyDir, 'bare.json')], VECTOR);
check('a descriptor with a bare 0;1 exits 3', run.code === 3, `exit ${run.code}: ${run.out}`);
check('and blames the spelling, not the wallet', /brackets BIP-389/.test(run.out) && !/different script type/.test(run.out), run.out);

const originRecord = join(verifyDir, 'origin-record.txt');
writeFileSync(
  originRecord,
  rewriteDescriptor((descriptor) => withChecksum(stripChecksum(descriptor).replace(/\[[0-9a-f]{8}\//, '[deadbee5/'))),
);
run = await runWallet(['--restore', '--expect-file', originRecord, '--verify-state', join(verifyDir, 'origin.json')], VECTOR);
check('a different key origin exits 3', run.code === 3, `exit ${run.code}: ${run.out}`);
check('and points at the script type or origin', /script type, key origin or derivation/.test(run.out), run.out);

// The spend proof keeps its own clock, so a drill that only compares addresses
// cannot read as a backup proved able to spend.
const spendState = join(verifyDir, 'spend-state.json');
run = await runWallet(['--restore', '--expect-file', localRecord, '--spend-check', '--verify-state', spendState], VECTOR);
check('a drill with --spend-check exits 0', run.code === 0, `exit ${run.code}: ${run.out}`);
let proofState = JSON.parse(readFileSync(spendState, 'utf8'));
check(
  'and dates the proof',
  Number.isFinite(Date.parse(proofState.spendCheckedAt)) && Math.abs(Date.now() - Date.parse(proofState.spendCheckedAt)) < 60_000,
  JSON.stringify(proofState),
);

// Age the proof, then drill without the flag: the address clock moves, the
// spend clock does not.
const OLD_PROOF = '2026-01-01T00:00:00.000Z';
writeFileSync(spendState, JSON.stringify({ ...proofState, spendCheckedAt: OLD_PROOF }));
run = await runWallet(['--restore', '--expect-file', localRecord, '--verify-state', spendState], VECTOR);
check('an address-only drill exits 0', run.code === 0, `exit ${run.code}: ${run.out}`);
proofState = JSON.parse(readFileSync(spendState, 'utf8'));
check('and does not refresh the spend clock', proofState.spendCheckedAt === OLD_PROOF, JSON.stringify(proofState));
check(
  'while the address clock does move',
  Date.parse(proofState.verifiedAt) > Date.parse(OLD_PROOF),
  JSON.stringify(proofState),
);
check('and it says the proof was left alone', /did not prove spending; the last proof is still/.test(run.out), run.out);

// A proof belongs to the record it was made against: re-pinning a different one
// makes it a fact about another file.
const otherRecord = join(verifyDir, 'other-record.txt');
writeFileSync(otherRecord, `${readFileSync(localRecord, 'utf8')}# a different record file\n`);
run = await runWallet(['--restore', '--expect-file', otherRecord, '--verify-state', spendState], VECTOR);
check('a drill against a different record exits 0', run.code === 0, `exit ${run.code}: ${run.out}`);
proofState = JSON.parse(readFileSync(spendState, 'utf8'));
check('and the old proof does not follow it', proofState.spendCheckedAt === null, JSON.stringify(proofState));
check('saying the spend clock is now empty', /no earlier proof applies/.test(run.out), run.out);
// The drill also lands in the audit log with the same timestamp as the state, so
// a state rewritten later cannot claim a drill the log never saw.
const auditOf = (path) => readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const bothState = join(verifyDir, 'both.json');
const drillLog = join(verifyDir, 'audit.jsonl');
run = await runWallet(
  ['--restore', '--expect-file', localRecord, '--spend-check', '--verify-state', bothState, '--audit', drillLog],
  VECTOR,
);
check('a drill with --audit exits 0', run.code === 0, `exit ${run.code}: ${run.out}`);
check('and says where the drill is recorded', run.out.includes(drillLog), run.out);
const drillState = JSON.parse(readFileSync(bothState, 'utf8'));
const drillEntry = auditOf(drillLog).at(-1);
check(
  'the entry is a drill carrying the same timestamp as the state',
  drillEntry.status === 'wallet-drill' && drillEntry.ts === drillState.verifiedAt,
  JSON.stringify(drillEntry),
);
check('with the same record hash', drillEntry.recordHash === drillState.recordHash, JSON.stringify(drillEntry));
check('and whether spending was proved', drillEntry.spendChecked === true, JSON.stringify(drillEntry));
check('and no phrase in it', !/abandon/.test(readFileSync(drillLog, 'utf8')), readFileSync(drillLog, 'utf8'));

const plainLog = join(verifyDir, 'plain-audit.jsonl');
run = await runWallet(['--restore', '--expect-file', localRecord, '--verify-state', join(verifyDir, 'plain.json'), '--audit', plainLog], VECTOR);
check('an address-only drill exits 0', run.code === 0, `exit ${run.code}: ${run.out}`);
check('and records spendChecked false', auditOf(plainLog).at(-1).spendChecked === false, readFileSync(plainLog, 'utf8'));

const failLog = join(verifyDir, 'fail-audit.jsonl');
const otherWallet = join(verifyDir, 'other-wallet.txt');
await runWallet(['--restore', '--fingerprint', otherWallet, '--count', '2'], 'legal winner thank year wave sausage worth useful legal winner thank yellow');
run = await runWallet(
  ['--restore', '--expect-file', otherWallet, '--audit', failLog, '--verify-state', join(verifyDir, 'fail.json')],
  VECTOR,
);
check('a failed drill exits 3', run.code === 3, `exit ${run.code}: ${run.out}`);
check('and appends nothing to the audit log', !existsSync(failLog), failLog);

run = await runWallet(['--restore', '--audit', failLog], VECTOR);
check('--audit without --expect-file exits 1', run.code === 1, `exit ${run.code}`);
check('and says what it needs', /needs --expect-file/.test(run.out), run.out.trim());
rmSync(verifyDir, { recursive: true, force: true });

console.log('\n== --expect misuse ==');
run = await runWallet(['--expect', accountXpub], VECTOR);
check('--expect without --restore exits 1', run.code === 1, `exit ${run.code}`);
check('and says --restore is needed', /needs --restore/.test(run.out), run.out.trim());

run = await runWallet(['--restore', '--expect', 'hello'], VECTOR);
check('a value that is neither xpub nor bech32 exits 1', run.code === 1, `exit ${run.code}`);

run = await runWallet(['--restore', '--expect'], VECTOR);
check('--expect without a value exits 1', run.code === 1, `exit ${run.code}`);

if (failures > 0) {
  console.error(`\nWALLET TESTS FAILED: ${failures} check(s) failed`);
  process.exitCode = 1;
} else {
  console.log('\nWALLET TESTS PASSED');
}
