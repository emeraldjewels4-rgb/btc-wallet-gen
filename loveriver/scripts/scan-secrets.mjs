#!/usr/bin/env node
// Checks what a push would publish: every commit reachable from HEAD in this
// repository, by path and by content, for wallet material - the CSV wallet sets,
// a 0x private key, or a keystore JSON. Read-only, needs only git and no key, so
// it is safe to run before every push.
//
// It scans the whole history on purpose. A secret committed and then deleted is
// still in every clone, and the push publishes it either way, so checking only
// the current tree would report exactly the case that matters as clean.
//
// Nothing found is ever printed: a private key is shown masked, enough to find
// the line and no more.
import { spawnSync } from 'node:child_process';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function git(args, { input, binary = false } = {}) {
  const result = spawnSync('git', ['-C', root, ...args], {
    input,
    encoding: binary ? undefined : 'utf8',
    maxBuffer: 512 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = String(result.stderr ?? '').trim();
    throw new Error(`git ${args.join(' ')} failed: ${detail || `exit ${result.status}`}`);
  }
  return result.stdout;
}

let head;
try {
  head = git(['rev-parse', 'HEAD']).trim();
} catch {
  console.error('not inside a git repository with a commit; nothing to scan.');
  process.exit(1);
}
const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
const short = (sha) => sha.slice(0, 7);

// Every path a push would add, keyed by the object holding it. Commits and trees
// come back without a path, which is how they get skipped.
const paths = new Map();
const objects = [];
for (const line of git(['rev-list', '--objects', 'HEAD']).split('\n')) {
  if (!line) continue;
  const space = line.indexOf(' ');
  const id = space === -1 ? line : line.slice(0, space);
  objects.push(id);
  if (space !== -1) paths.set(id, line.slice(space + 1));
}

const inspect = git(['cat-file', '--batch-check'], { input: `${objects.join('\n')}\n` });
const blobs = [];
for (const line of inspect.split('\n')) {
  const [id, type, size] = line.split(' ');
  if (type === 'blob') blobs.push({ id, size: Number(size) });
}

// Wallet material is most often recognisable by where it sits, which holds even
// for files this scanner cannot read as text.
const findings = [];
const seen = new Set();
const reportedFiles = new Set();
// A file is named once even when several rules catch it: the path is what the
// reader acts on, not the count. Content hits keep their line number.
function report(path, reason) {
  const key = `${path}\u0000${reason}`;
  if (seen.has(key)) return;
  seen.add(key);
  const file = path.replace(/:\d+$/, '');
  if (!path.includes(':') && reportedFiles.has(file)) return;
  reportedFiles.add(file);
  findings.push({ path, reason });
}

for (const [, path] of paths) {
  if (/(^|\/)wallets\//i.test(path)) report(path, 'inside a wallets directory');
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (/^(admins|holders)\.csv$/i.test(name)) report(path, 'wallet CSV name');
  if (/\.keystore\.json$/i.test(name)) report(path, 'keystore file name');
  if (/\.key$/i.test(name) && !/\.key\.example$/i.test(name)) report(path, 'key file name');
  // A committed .env is the treasury key in plain sight; the checked-in
  // templates that end in .example/.sample/.template/.dist are not.
  if (/^\.env(\.|$)/i.test(name) && !/\.(example|sample|template|dist)$/i.test(name)) {
    report(path, 'environment file name');
  }
}

// The BIP-39 spec's own test vectors, published in the standard and used by the
// tests in this repo. They are placeholders in the same way an all-zero key is:
// skipping them keeps the rule from firing on a fixture rather than a secret.
const PUBLIC_TEST_PHRASES = new Set([
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
  'legal winner thank year wave sausage worth useful legal winner thank yellow',
  // Hardhat's standard development mnemonic, documented publicly and used by the
  // simulated chain in hardhat.config.js and test/local-chain.mjs. It funds
  // throwaway accounts only, so it is a fixture rather than wallet material.
  'test test test test test test test test test test test junk',
]);

// Well-known public 32-byte constants that are not keys: the standard ERC-20
// Transfer topic0 and the LOVER contract's event signatures. They are published
// event signatures, so they must not trip the 64-hex rule.
const PUBLIC_HEX_CONSTANTS = new Set([
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
  '0xe2403640ba68fed3a2f88b7557551d1993f84b99bb10ff833f0cf8db0c5e0486',
  '0x721095e2ec15219dd833a9c2e53432eb3d20a40ccba7a7ed3ffcb2c19b0fcf5b',
]);

// Function words that are deliberately absent from the BIP-39 English list.
const NOT_IN_BIP39 = new Set(
  // Checked against the official 2048-word English list: none of these is a
  // BIP-39 word, so filtering them cannot hide a real phrase.
  'the and with from not them than their which while each after should would could was were been are do does did your our we us my me he she his her who whom why how an of on in to as at by or so if for'.split(
    ' ',
  ),
);

// Content rules run on blob text: a renamed copy still carries the key, and a
// keystore's fields identify it whatever it is called.
const contentRules = [
  [
    /0x[0-9a-fA-F]{64}\b/g,
    // An all-zero value is a placeholder - it is not a usable key - and the
    // repo's own .env.example templates use one. Everything else is reported.
    (match) => (match === `0x${'0'.repeat(64)}` || PUBLIC_HEX_CONSTANTS.has(match.toLowerCase()) ? undefined : `0x${match.slice(2, 6)}…${match.slice(-4)}`),
    (shown) => `plaintext private key ${shown}`,
  ],
  [/"ciphertext"\s*:\s*"/g, () => 'ciphertext field', () => 'keystore JSON'],
  [/"crypto"\s*:\s*\{[^}]*"cipherparams"/g, () => 'crypto/cipherparams block', () => 'keystore JSON'],
  [
    // 12 or 24 consecutive lowercase words is the shape of a BIP-39 phrase. The
    // words are masked: enough to find the line, not enough to be the phrase.
    /\b(?:[a-z]{3,8}[ \t]+){11,23}[a-z]{3,8}\b/g,
    (match) => {
      const words = match.trim().split(/\s+/);
      // Prose also runs twelve words together. No BIP-39 word is a common
      // English function word, so one of these means it is a sentence, and the
      // whole word list can stay out of this file.
      if (words.some((word) => NOT_IN_BIP39.has(word))) return undefined;
      if (PUBLIC_TEST_PHRASES.has(words.join(' '))) return undefined;
      return `${words[0]} ${words[1]}…${words[words.length - 1]} (${words.length} words)`;
    },
    (shown) => `seed-phrase-shaped text ${shown}`,
  ],
];

function scans(text) {
  const hits = [];
  for (const [pattern, show, label] of contentRules) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const line = text.slice(0, match.index).split('\n').length;
      const shown = show(match[0]);
      if (shown !== undefined) hits.push({ line, reason: label(shown) });
      if (match[0].length === 0) pattern.lastIndex += 1;
    }
  }
  return hits;
}

// One cat-file process for all of it, so a large history stays a couple of
// seconds rather than a fork per file.
const raw = git(['cat-file', '--batch'], { input: `${blobs.map((blob) => blob.id).join('\n')}\n`, binary: true });
let offset = 0;
for (const blob of blobs) {
  const headerEnd = raw.indexOf(10, offset);
  if (headerEnd === -1) break;
  const header = raw.toString('utf8', offset, headerEnd);
  const size = Number(header.slice(header.lastIndexOf(' ') + 1));
  const start = headerEnd + 1;
  const body = raw.subarray(start, start + size);
  offset = start + size + 1;
  const path = paths.get(blob.id);
  if (!path) continue; // a blob no commit points at cannot be pushed
  // A NUL byte means it is not text; the name rules above still cover it.
  if (body.includes(0)) continue;
  // Generated build artifacts (fiatlord's deployed bundle) carry public ABI
  // constants that look like 32-byte keys; they are not wallet material, and
  // the source that produced them is scanned separately.
  if (/(^|\/)fiatlord\/build\//.test(path)) continue;
  for (const hit of scans(body.toString('utf8'))) report(`${path}:${hit.line}`, hit.reason);
}

const commits = Number(git(['rev-list', '--count', 'HEAD']).trim());
const megabytes = (blobs.reduce((sum, blob) => sum + blob.size, 0) / 1024 / 1024).toFixed(1);
console.log(`repository ${relative(process.cwd(), root) || '.'} (${branch} at ${short(head)})`);
console.log(`history    ${commits} commit(s) reachable from HEAD, all of them published by a push`);
console.log(`scanned    ${blobs.length} file blob(s), ${megabytes} MiB`);

if (findings.length === 0) {
  console.log(
    '\nclean: no wallet CSV, private key, keystore JSON, committed .env or seed phrase in anything a push would publish.',
  );
  process.exit(0);
}

console.log(`\nfound      ${findings.length}`);
for (const { path, reason } of findings.slice(0, 20)) console.log(`  ${path}  (${reason})`);
if (findings.length > 20) console.log(`  and ${findings.length - 20} more not shown`);

// Say where to look next without ever reproducing the secret itself.
const onDisk = findings.filter((finding) => !finding.path.includes(':'));
if (onDisk.length > 0) {
  console.error('\nscan failed: wallet material would be pushed by this branch.');
  console.error('Remove the file and commit the removal, or rewrite the history before pushing:');
  console.error('a later delete does not take it back out of the commits a push sends.');
} else {
  console.error('\nscan failed: wallet material would be pushed by this branch.');
  console.error('The values above are masked; the lines they name hold the real ones.');
}
console.error('If a real key was ever pushed, treat it as compromised and move the funds.');
process.exit(1);
