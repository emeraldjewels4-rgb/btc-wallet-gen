#!/usr/bin/env node
/**
 * Refuse to ship key material.
 *
 * Scans tracked file contents for things that must never reach a commit: a
 * BIP-39 seed phrase, a WIF or extended private key, an EVM private key, a PEM
 * private key block, or a live Slack token or webhook URL. It also fails when a
 * real `.env` file is tracked or is not ignored, because a committed `.env` is
 * the same leak by a shorter route.
 *
 * Templates stay usable: any path ending in `.example` is never treated as a
 * real environment file, and values that are obviously placeholders (all zeros,
 * `XXX`, `YOUR_KEY`, `<...>`) are not reported. `.env.example` is scanned like
 * anything else, so a real key pasted into the template is still caught.
 *
 * Usage:
 *   npm run scan:secrets              # tracked files, as the index would commit them
 *   npm run scan:secrets -- --staged  # only what is staged (pre-commit hook)
 *   node secret-scan.mjs --root DIR   # scan another checkout (used by its tests)
 *
 * Exit codes: 0 clean, 1 something was found, 2 the scan itself could not run.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateMnemonic, wordlists } from 'bip39';
import { decode as decodeWif } from 'wif';

const rootArg = process.argv.indexOf('--root');
const ROOT = rootArg === -1
  ? dirname(fileURLToPath(import.meta.url))
  : resolve(process.argv[rootArg + 1] ?? '.');
const MAX_BYTES = 2 * 1024 * 1024;
const STAGED = process.argv.includes('--staged');

// Binary files are not searched: a key cannot be pasted into a PNG in a way this
// scanner could read, and decoding them would only produce noise.
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.gz',
  '.br', '.woff', '.woff2', '.ttf', '.otf', '.mp4', '.mov', '.wasm', '.node',
]);

const WORDLIST = new Set(wordlists.english);
const MNEMONIC_LENGTHS = [24, 21, 18, 15, 12];

/**
 * Phrases that are public by design and have to stay in the repository.
 *
 * Matched by SHA-256 rather than by text so the list cannot exempt a phrase it
 * does not already name, and so a real seed pasted into a test or a document is
 * still caught. Do not add anything here unless it is published material with a
 * fixed value.
 */
const PUBLIC_TEST_PHRASES = new Map([
  // BIP-39 spec, "Test vector 1" (also the vector Hardhat's docs use).
  ['c557eec878dfd852ba3f88087c4f350f09c55537ab5e549c3cd14320ec3cef38', 'BIP-39 test vector 1'],
  // BIP-39 spec, "Test vector 2" (passphrase TREZOR).
  ['ecb0e7ba498c5920991f0b3483e91f7abafa9ecc6bd82a9a51494589592b1a8f', 'BIP-39 test vector 2'],
  // Hardhat's documented default account mnemonic, used by hardhat.config.js
  // and by the rehearsal chain that must agree with it.
  ['f79cd64f9cea237897b8133e4b905b361c6f166faa5a1c64c32280938f5b707e', "Hardhat's default dev mnemonic"],
]);

function phraseHash(phrase) {
  return createHash('sha256').update(phrase).digest('hex');
}

function git(args, options = {}) {
  const result = spawnSync('git', args, { cwd: ROOT, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, ...options });
  if (result.error || result.status !== 0) {
    const detail = (result.stderr || Buffer.from('')).toString('utf8').trim();
    console.error(`error: git ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`);
    process.exit(2);
  }
  return result.stdout;
}

/** Paths this scan is responsible for: the index, or only the staged additions. */
function targetPaths() {
  const args = STAGED
    ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']
    : ['ls-files', '-z'];
  return git(args).toString('utf8').split('\0').filter(Boolean);
}

/** Content as it would be committed, so a dirty working tree cannot mask a leak. */
function stagedContent(path) {
  return git(['show', `:${path}`]);
}

function diskContent(path) {
  return readFileSync(join(ROOT, path));
}

function isText(buffer, path) {
  const extension = path.slice(path.lastIndexOf('.')).toLowerCase();
  if (BINARY_EXTENSIONS.has(extension)) return false;
  if (buffer.length > MAX_BYTES) return false;
  // A NUL byte in the first 8 KiB is how git itself decides a file is binary.
  const head = buffer.subarray(0, 8192);
  return !head.includes(0);
}

// A value that cannot be a real secret. Kept narrow on purpose: it should not
// give a placeholder-looking real key a pass, so only shapes a real key can
// never take are listed.
function isPlaceholder(value) {
  const trimmed = value.trim().replace(/^['"]|['"]$/g, '');
  if (trimmed.length === 0) return true;
  if (/^0x0{64}$/i.test(trimmed)) return true; // the .env.example template value
  if (/^(x{3,}|y{3,}|z{3,}|a{3,}|b{3,}|c{3,})$/i.test(trimmed)) return true;
  if (/^(your[_-]?key|changeme|replace[_-]?me|placeholder|example|todo)$/i.test(trimmed)) return true;
  if (/^<[^>]*>$/.test(trimmed)) return true;
  return false;
}

const RULES = [
  {
    name: 'PEM private key block',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY(?: BLOCK)?-----/g,
    detail: () => 'a private key block',
  },
  {
    name: 'extended private key',
    // xprv/yprv/zprv (mainnet BIP-32), tprv/uprv/vprv (testnet).
    pattern: /\b(?:xprv|yprv|zprv|tprv|uprv|vprv)[1-9A-HJ-NP-Za-km-z]{100,110}\b/g,
    detail: (match) => `${match.slice(0, 4)}… extended private key`,
  },
  {
    name: 'WIF private key',
    pattern: /\b[5KLc9][1-9A-HJ-NP-Za-km-z]{50,51}\b/g,
    validate: (match) => {
      try {
        const decoded = decodeWif(match);
        return decoded.privateKey.length === 32;
      } catch {
        return false;
      }
    },
    detail: () => 'a WIF-encoded private key',
  },
  {
    name: 'EVM private key',
    // A 0x-prefixed 32-byte value, or an unprefixed one on a line that says what
    // it is. Bare 64-hex is far too common (tx ids, hashes) to flag on its own.
    pattern: /\b(0x[0-9a-fA-F]{64})\b/g,
    validate: (match) => !isPlaceholder(match),
    detail: () => 'a 32-byte hex private key',
  },
  {
    name: 'EVM private key (assigned)',
    pattern: /(?:private[_-]?key|priv[_-]?key|secret[_-]?key|signer)\s*[:=]\s*['"]?([0-9a-fA-F]{64})\b/gi,
    validate: (match, value) => !isPlaceholder(value),
    detail: () => 'a 32-byte hex private key next to a key name',
  },
  {
    name: 'Slack token',
    pattern: /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/g,
    detail: () => 'a Slack token',
  },
  {
    name: 'Slack webhook URL',
    pattern: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+/g,
    // The example file documents the shape with XXX/YYY/ZZZ, which cannot work.
    validate: (match) => {
      const parts = match.split('/services/')[1].split('/');
      return parts.every((part) => part.length >= 6 && !/^(x+|y+|z+)$/i.test(part));
    },
    detail: () => 'a Slack webhook URL with a real token',
  },
];

/** Line number for a character offset, without splitting the file first. */
function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= offset) low = mid; else high = mid - 1;
    }
    return low + 1;
  };
}

/**
 * BIP-39 phrases are found by structure and then confirmed by checksum, so prose
 * is never reported and a scrambled list of dictionary words is not either.
 */
function findMnemonics(text, lineOf) {
  const findings = [];
  const tokens = [];
  for (const match of text.matchAll(/[a-z]{3,8}/g)) {
    tokens.push({ word: match[0], offset: match.index });
  }
  const tryWindow = (start, size) => {
    const slice = tokens.slice(start, start + size);
    if (slice.length < size) return;
    if (!slice.every((token) => WORDLIST.has(token.word))) return;
    const phrase = slice.map((token) => token.word).join(' ');
    if (!validateMnemonic(phrase)) return;
    if (PUBLIC_TEST_PHRASES.has(phraseHash(phrase))) return;
    findings.push({
      line: lineOf(slice[0].offset),
      what: `${size}-word BIP-39 seed phrase`,
    });
  };
  for (const size of MNEMONIC_LENGTHS) {
    for (let start = 0; start + size <= tokens.length; start += 1) tryWindow(start, size);
  }
  return findings;
}

function scanText(path, text) {
  const findings = [];
  const lineOf = lineIndex(text);

  for (const finding of findMnemonics(text, lineOf)) findings.push({ path, ...finding });

  for (const rule of RULES) {
    for (const match of text.matchAll(rule.pattern)) {
      const value = match[1] || match[0];
      if (rule.validate && !rule.validate(match[0], value)) continue;
      findings.push({ path, line: lineOf(match.index), what: rule.detail(match[0]) });
    }
  }
  return findings;
}

function isRealEnvironmentFile(path) {
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (!base.startsWith('.env')) return false;
  return !base.endsWith('.example');
}

const paths = targetPaths();
const findings = [];
const scanned = [];

for (const path of paths) {
  if (isRealEnvironmentFile(path)) {
    findings.push({ path, line: 1, what: 'a real .env file is tracked (templates end in .example)' });
    // Its contents are not printed or searched: the fix is to remove the file
    // from the index, not to sanitise it.
    continue;
  }
  let buffer;
  try {
    buffer = STAGED ? stagedContent(path) : diskContent(path);
  } catch {
    continue; // Deleted between listing and reading; nothing to scan.
  }
  if (!isText(buffer, path)) continue;
  scanned.push(path);
  findings.push(...scanText(path, buffer.toString('utf8')));
}

// A `.env` sitting in the tree but not ignored can be committed with a single
// `git add`, which is the leak this check exists to prevent. `--others
// --exclude-standard` lists exactly the files git would offer to add.
const workingTreeEnvs = git(['ls-files', '-z', '--others', '--exclude-standard'])
  .toString('utf8')
  .split('\0')
  .filter((path) => path && isRealEnvironmentFile(path));

if (findings.length === 0 && workingTreeEnvs.length === 0) {
  console.log(`secret scan: ${scanned.length} file(s) scanned, no key material found`);
  process.exit(0);
}
if (findings.length === 0) {
  console.error(`secret scan: no key material in ${scanned.length} scanned file(s), but .env files are not ignored`);
  for (const path of workingTreeEnvs) console.error(`  ${path}  an untracked .env file is not ignored; add it to .gitignore`);
  process.exit(1);
}

console.error(`secret scan: ${findings.length} problem(s) in ${scanned.length} scanned file(s)`);
for (const finding of findings) {
  // The value itself is never printed. A leak that reaches a CI log is a second
  // leak, and a pre-commit hook writes to a terminal that may be recorded.
  console.error(`  ${finding.path}:${finding.line}  ${finding.what}`);
}
if (workingTreeEnvs.length > 0) {
  for (const path of workingTreeEnvs) console.error(`  ${path}  an untracked .env file is not ignored; add it to .gitignore`);
}
console.error('');
console.error('Remove the value from the file, then rotate it: it is already on a disk.');
console.error('If this is a false positive, change the fixture so it cannot be mistaken');
console.error('for a real key (all-zero or XXX placeholders are already excluded).');
process.exit(1);
