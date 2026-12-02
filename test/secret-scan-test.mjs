#!/usr/bin/env node
/**
 * Tests for secret-scan.mjs.
 *
 * Each case builds a throwaway git repository, commits it, and runs the real
 * scanner against it with --root. That matters: the scanner reads the index
 * rather than the working tree, so a test that only wrote files would prove
 * nothing about what a commit would contain.
 *
 * The fixtures that are supposed to be caught are generated at run time
 * (randomBytes, generateMnemonic, wif.encode) instead of being written down, so
 * this file never contains a key of its own.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateMnemonic } from 'bip39';
import { encode as encodeWif } from 'wif';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCANNER = join(ROOT, 'secret-scan.mjs');

let passed = 0;
const failures = [];

function check(name, ok, detail = '') {
  if (ok) {
    console.log(`  PASS  ${name}`);
    passed += 1;
  } else {
    console.log(`  FAIL  ${name}${detail ? ` -> ${detail}` : ''}`);
    if (detail) failures.push(`${name}: ${detail}`);
    else failures.push(name);
  }
}

function git(directory, args) {
  const result = spawnSync('git', args, { cwd: directory, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

/** A committed repository holding `files`, with a .gitignore unless one is given. */
function makeRepo(files) {
  const directory = mkdtempSync(join(tmpdir(), 'secret-scan-test-'));
  git(directory, ['init', '-q', '-b', 'main']);
  git(directory, ['config', 'user.email', 'test@example.com']);
  git(directory, ['config', 'user.name', 'secret scan test']);
  const all = { '.gitignore': '.env\n', ...files };
  for (const [path, content] of Object.entries(all)) {
    const full = join(directory, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  git(directory, ['add', '-A']);
  git(directory, ['commit', '-qm', 'fixture']);
  return directory;
}

function scan(directory, extra = []) {
  const result = spawnSync(process.execPath, [SCANNER, '--root', directory, ...extra], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  return { status: result.status, output: `${result.stdout || ''}${result.stderr || ''}` };
}

// The .env.example from this repository, including the shapes that must not trip
// the scanner: a 64-zero key and a XXX/YYY/ZZZ webhook.
const ENV_TEMPLATE = [
  'TREASURY_PRIVATE_KEY=0x0000000000000000000000000000000000000000000000000000000000000000',
  '# SLACK_WEBHOOK_URL=https://hooks.slack.com/services/XXX/YYY/ZZZ',
  '# MAX_REFILL_ETH=0.01',
  '',
].join('\n');

const CLEAN = {
  'README.md': 'Generate a wallet locally. Run `node wallet.mjs`. Prose, no keys.\n',
  'hardhat.config.js': "const accounts = { mnemonic: 'test test test test test test test test test test test junk' };\n",
  'recovery.md': 'Test vector: abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about\n',
  '.env.example': ENV_TEMPLATE,
  '.env.upload.example': 'UPLOAD_URL=https://example.invalid\nUPLOAD_TOKEN=YOUR_TOKEN\n',
};

console.log('secret scan tests');

console.log('\n== the repository as it stands is clean ==');
{
  const repo = makeRepo(CLEAN);
  const result = scan(repo);
  check('templates, test vectors and the dev mnemonic are not reported', result.status === 0, result.output.trim().split('\n').slice(0, 3).join(' | '));
  check('a clean scan says so', /no key material found/.test(result.output), result.output.trim());
  check('the *.example files are scanned rather than skipped silently', /file\(s\) scanned/.test(result.output), result.output.trim());
}

console.log('\n== key material is caught ==');
{
  const mnemonic = generateMnemonic();
  const repo = makeRepo({ ...CLEAN, 'notes.md': `backup: ${mnemonic}\n` });
  const result = scan(repo);
  check('a freshly generated BIP-39 phrase fails the scan', result.status === 1, `exit ${result.status}`);
  check('and is named as a seed phrase', /BIP-39 seed phrase/.test(result.output), result.output.trim());
  check('the phrase itself is not printed', !result.output.includes(mnemonic.split(' ')[0] + ' ' + mnemonic.split(' ')[1]), 'first words leaked into output');
}
{
  const wif = encodeWif({ version: 128, privateKey: randomBytes(32), compressed: true });
  const result = scan(makeRepo({ ...CLEAN, 'key.txt': `${wif}\n` }));
  check('a WIF private key fails', result.status === 1 && /WIF/.test(result.output), `exit ${result.status}`);
  check('the WIF is not printed', !result.output.includes(wif), 'key leaked into output');
}
{
  // A real extended key is 111 characters: the 4-character prefix plus 107 of
  // base58 payload, so the fixture has to be that long to be realistic.
  const base58 = randomBytes(96).toString('base64').replace(/[^1-9A-HJ-NP-Za-km-z]/g, '');
  const extended = `xprv${base58.slice(0, 107).padEnd(107, '2')}`;
  const result = scan(makeRepo({ ...CLEAN, 'derivation.txt': `${extended}\n` }));
  check('an extended private key fails', result.status === 1 && /extended private key/.test(result.output), `exit ${result.status}`);
}
{
  const evmKey = `0x${randomBytes(32).toString('hex')}`;
  const result = scan(makeRepo({ ...CLEAN, 'treasury.js': `export const key = '${evmKey}';\n` }));
  check('a 0x 32-byte private key fails', result.status === 1 && /hex private key/.test(result.output), `exit ${result.status}`);
  check('the EVM key is not printed', !result.output.includes(evmKey.slice(2)), 'key leaked into output');
}
{
  // Assembled from parts on purpose: a literal PEM header in a committed file
  // is exactly what the scanner reports, and this fixture is not worth an
  // exemption.
  const begin = ['-----BEGIN', 'OPENSSH', 'PRIVATE KEY-----'].join(' ');
  const end = ['-----END', 'OPENSSH', 'PRIVATE KEY-----'].join(' ');
  const result = scan(makeRepo({ ...CLEAN, 'id_ed25519': `${begin}\nb3BlbnNzaC1rZXktdjEAAAAA\n${end}\n` }));
  check('a PEM private key block fails', result.status === 1 && /private key block/.test(result.output), `exit ${result.status} ${result.output.trim().split('\n')[1] || ''}`);
}
{
  const token = `xoxb-${randomBytes(8).toString('hex')}-${randomBytes(8).toString('hex')}`;
  const result = scan(makeRepo({ ...CLEAN, 'notify.env.txt': `SLACK=${token}\n` }));
  check('a Slack token fails', result.status === 1 && /Slack token/.test(result.output), `exit ${result.status}`);
}
{
  const hook = `https://hooks.slack.com/services/T${randomBytes(6).toString('hex')}/B${randomBytes(6).toString('hex')}/${randomBytes(12).toString('hex')}`;
  const result = scan(makeRepo({ ...CLEAN, 'alerts.md': `${hook}\n` }));
  check('a real Slack webhook fails', result.status === 1 && /Slack webhook/.test(result.output), `exit ${result.status}`);
}

console.log('\n== real .env files are caught ==');
{
  const repo = makeRepo({ ...CLEAN, '.env': 'TREASURY_PRIVATE_KEY=0xdeadbeef\n' });
  git(repo, ['add', '-f', '.env']);
  git(repo, ['commit', '-qm', 'add env']);
  const result = scan(repo);
  check('a tracked .env file fails even when ignored', result.status === 1 && /real \.env file/.test(result.output), `exit ${result.status}`);
}
{
  const repo = makeRepo({ ...CLEAN, '.gitignore': '' });
  writeFileSync(join(repo, '.env'), 'TREASURY_PRIVATE_KEY=0xdeadbeef\n');
  const result = scan(repo);
  check('an unignored .env file fails', result.status === 1 && /not ignored/.test(result.output), `exit ${result.status}`);
}

console.log('\n== staging is what counts ==');
{
  const repo = makeRepo({ ...CLEAN, 'notes.md': 'clean\n' });
  const staged = `${generateMnemonic()}`;
  writeFileSync(join(repo, 'notes.md'), `backup: ${staged}\n`);
  const beforeStaging = scan(repo, ['--staged']);
  check('an unstaged secret does not fail a commit', beforeStaging.status === 0, `exit ${beforeStaging.status}`);

  git(repo, ['add', 'notes.md']);
  const afterStaging = scan(repo, ['--staged']);
  check('the same secret fails once staged', afterStaging.status === 1, `exit ${afterStaging.status}`);

  git(repo, ['reset', '-q', 'notes.md']);
  const afterReset = scan(repo, ['--staged']);
  check('unstaging it clears the failure', afterReset.status === 0, `exit ${afterReset.status}`);
}

console.log('');
if (failures.length === 0) {
  console.log(`SECRET SCAN TESTS PASSED (${passed} checks)`);
  process.exit(0);
}
console.error(`SECRET SCAN TESTS FAILED (${failures.length} of ${passed + failures.length})`);
for (const failure of failures) console.error(`  ${failure}`);
process.exit(1);
