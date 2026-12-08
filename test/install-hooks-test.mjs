#!/usr/bin/env node
/**
 * Tests for install-hooks.mjs.
 *
 * Each case builds a throwaway repository holding a copy of the installer and a
 * pair of stub hooks that print a marker and exit 1. The stubs are what make the
 * important assertion possible: not that `core.hooksPath` holds the right string,
 * but that a commit and a push actually run the hooks afterwards - and still go
 * through with --no-verify, which is the escape hatch a false positive needs.
 *
 * The real hooks are checked separately: they must be present and executable, so
 * the stubs cannot pass for a directory that is empty in the checkout.
 */

import { spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { annotateFailure } from './annotate.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER = join(REPO, 'install-hooks.mjs');

let passed = 0;
const failures = [];

function check(name, ok, detail = '') {
  if (ok) {
    console.log(`  PASS  ${name}`);
    passed += 1;
  } else {
    console.log(`  FAIL  ${name}${detail ? ` -> ${detail}` : ''}`);
    annotateFailure(name, detail);
    failures.push(detail ? `${name}: ${detail}` : name);
  }
}

function git(directory, args) {
  const result = spawnSync('git', args, { cwd: directory, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '', output: `${result.stdout || ''}${result.stderr || ''}` };
}

function mustGit(directory, args) {
  const result = git(directory, args);
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.output.trim()}`);
  return result;
}

function hooksPath(directory) {
  const result = git(directory, ['config', '--local', '--get', 'core.hooksPath']);
  return result.status === 0 ? result.stdout.trim() : null;
}

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** A repository with the installer at its root and stub hooks that always fail. */
function makeRepo() {
  const directory = mkdtempSync(join(tmpdir(), 'install-hooks-test-'));
  mustGit(directory, ['init', '-q', '-b', 'main']);
  mustGit(directory, ['config', 'user.email', 'test@example.com']);
  mustGit(directory, ['config', 'user.name', 'hook install test']);
  copyFileSync(INSTALLER, join(directory, 'install-hooks.mjs'));

  mkdirSync(join(directory, 'hooks'));
  for (const hook of ['pre-commit', 'pre-push']) {
    const path = join(directory, 'hooks', hook);
    writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "stub-${hook}-ran" >&2\nexit 1\n`);
    chmodSync(path, 0o755);
  }

  writeFileSync(join(directory, 'notes.md'), 'a note\n');
  mustGit(directory, ['add', '-A']);
  // The fixture is committed before the installer runs, so hooks are disabled
  // for this one commit even on a machine with a global core.hooksPath.
  mustGit(directory, ['-c', 'core.hooksPath=/nonexistent', 'commit', '-qm', 'fixture']);
  return directory;
}

function install(directory) {
  const result = spawnSync(process.execPath, [join(directory, 'install-hooks.mjs')], {
    cwd: directory,
    encoding: 'utf8',
  });
  return { status: result.status, output: `${result.stdout || ''}${result.stderr || ''}` };
}

console.log('hook install tests');

console.log('\n== the hooks this repository ships are executable ==');
{
  const missing = ['pre-commit', 'pre-push'].filter((hook) => !executable(join(REPO, 'hooks', hook)));
  check('hooks/pre-commit and hooks/pre-push exist and are executable', missing.length === 0, `not executable: ${missing.join(', ')}`);
}

console.log('\n== a fresh clone is configured ==');
{
  const repo = makeRepo();
  check('a clone starts without core.hooksPath', hooksPath(repo) === null, `got ${hooksPath(repo)}`);

  const result = install(repo);
  check('the installer exits 0', result.status === 0, `exit ${result.status}: ${result.output.trim()}`);
  check('core.hooksPath is set to hooks', hooksPath(repo) === 'hooks', `got ${hooksPath(repo)}`);

  // One check for both promises in the output: what the hooks do, and the way
  // past one if it fires on something harmless.
  const says = /commit scans staged files/.test(result.output) && /--no-verify/.test(result.output);
  check('it says what the hooks now do and names the escape hatch', says, result.output.trim());
}

console.log('\n== a second install changes nothing ==');
{
  const repo = makeRepo();
  install(repo);
  const again = install(repo);
  const stored = mustGit(repo, ['config', '--local', '--get-all', 'core.hooksPath']).stdout.trim();
  check('the second run exits 0 and leaves one value', again.status === 0 && stored === 'hooks', `exit ${again.status}, stored "${stored}"`);
}

console.log('\n== a deliberate setting is replaced, not silently ==');
{
  const repo = makeRepo();
  mustGit(repo, ['config', '--local', 'core.hooksPath', '.githooks']);
  const result = install(repo);
  check('the value is replaced and the old one is named', hooksPath(repo) === 'hooks' && result.output.includes('.githooks'), `got ${hooksPath(repo)}: ${result.output.trim()}`);
}

console.log('\n== the hooks actually run, and --no-verify still skips them ==');
{
  const repo = makeRepo();
  install(repo);

  writeFileSync(join(repo, 'notes.md'), 'a changed note\n');
  mustGit(repo, ['add', 'notes.md']);
  const blocked = git(repo, ['commit', '-qm', 'should be refused']);
  check('a commit runs the pre-commit hook', blocked.status !== 0 && blocked.output.includes('stub-pre-commit-ran'), `exit ${blocked.status}: ${blocked.output.trim()}`);

  const bypassed = git(repo, ['commit', '--no-verify', '-qm', 'bypassed on purpose']);
  check('git commit --no-verify goes through', bypassed.status === 0, `exit ${bypassed.status}: ${bypassed.output.trim()}`);

  const remote = mkdtempSync(join(tmpdir(), 'install-hooks-remote-'));
  mustGit(remote, ['init', '--bare', '-q']);
  mustGit(repo, ['remote', 'add', 'origin', remote]);

  const pushBlocked = git(repo, ['push', '-q', 'origin', 'main']);
  check('a push runs the pre-push hook', pushBlocked.status !== 0 && pushBlocked.output.includes('stub-pre-push-ran'), `exit ${pushBlocked.status}: ${pushBlocked.output.trim()}`);

  const pushBypassed = git(repo, ['push', '--no-verify', '-q', 'origin', 'main']);
  const arrived = git(remote, ['rev-parse', '--verify', 'main']).status === 0;
  check('git push --no-verify goes through and the branch lands', pushBypassed.status === 0 && arrived, `exit ${pushBypassed.status}: ${pushBypassed.output.trim()}`);
}

console.log('\n== outside a checkout there is nothing to install, and prepare must not fail ==');
{
  // A source tarball, or a Docker image built from a COPY without .git, runs this
  // from `prepare`. Exiting non-zero here fails `npm install` and `npm ci` over
  // hooks that could not run in that tree anyway.
  const directory = mkdtempSync(join(tmpdir(), 'install-hooks-plain-'));
  copyFileSync(INSTALLER, join(directory, 'install-hooks.mjs'));
  const result = install(directory);
  check('a directory with no git exits 0 so prepare does not fail', result.status === 0, `exit ${result.status}: ${result.output.trim()}`);
  check('it says it left the setting alone', /leaving core\.hooksPath alone/.test(result.output), result.output.trim());
  check('and says why: no work tree', /not a git work tree/.test(result.output), result.output.trim());
}

console.log('\n== a copy vendored into another repository leaves it alone ==');
{
  // The package is private, so this should not arise; if it ever does, the
  // surrounding repository must not have its commits routed through our hooks.
  const host = makeRepo();
  const nested = join(host, 'vendor', 'btc-wallet-gen');
  mkdirSync(nested, { recursive: true });
  copyFileSync(INSTALLER, join(nested, 'install-hooks.mjs'));

  const vendored = install(nested);
  check('the vendored copy exits 0', vendored.status === 0, `exit ${vendored.status}: ${vendored.output.trim()}`);
  check('it says it left the setting alone', /leaving core\.hooksPath alone/.test(vendored.output), vendored.output.trim());
  check('the surrounding repository is not touched', hooksPath(host) === null, `got ${hooksPath(host)}`);

  // The control: the same installer at the host's own root does configure it, so
  // the guard is about where the file sits, not about refusing nested paths.
  const atRoot = install(host);
  check('the same installer at the work-tree root configures it', atRoot.status === 0 && hooksPath(host) === 'hooks', `exit ${atRoot.status}, got ${hooksPath(host)}`);
}

console.log('');
if (failures.length === 0) {
  console.log(`HOOK INSTALL TESTS PASSED (${passed} checks)`);
  process.exit(0);
}
console.error(`HOOK INSTALL TESTS FAILED (${failures.length} of ${passed + failures.length})`);
for (const failure of failures) console.error(`  ${failure}`);
process.exit(1);
