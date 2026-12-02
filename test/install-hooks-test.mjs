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

console.log('\n== the hooks this repository ships are where the installer points ==');
{
  let allPresent = true;
  for (const hook of ['pre-commit', 'pre-push']) {
    const path = join(REPO, 'hooks', hook);
    let executable = true;
    try {
      accessSync(path, constants.X_OK);
    } catch {
      executable = false;
    }
    check(`hooks/${hook} exists and is executable`, executable, path);
    allPresent = allPresent && executable;
  }
  check('every hook the installer names is present', allPresent, 'a hook is missing or not executable');
}

console.log('\n== a fresh clone is configured ==');
{
  const repo = makeRepo();
  check('a clone starts without core.hooksPath', hooksPath(repo) === null, `got ${hooksPath(repo)}`);

  const result = install(repo);
  check('the installer exits 0', result.status === 0, `exit ${result.status}: ${result.output.trim()}`);
  check('core.hooksPath is set to hooks', hooksPath(repo) === 'hooks', `got ${hooksPath(repo)}`);
  check('it says what the hooks now do', /commit scans staged files/.test(result.output), result.output.trim());
  check('it names the escape hatch', /--no-verify/.test(result.output), result.output.trim());
  check('the setting is local, not global', mustGit(repo, ['config', '--local', '--get', 'core.hooksPath']).stdout.trim() === 'hooks', 'local value differs');
}

console.log('\n== a second install changes nothing ==');
{
  const repo = makeRepo();
  install(repo);
  const again = install(repo);
  check('the second run exits 0', again.status === 0, `exit ${again.status}: ${again.output.trim()}`);
  check('it reports the setting as already there', /already set/.test(again.output), again.output.trim());
  check('core.hooksPath still holds one value', mustGit(repo, ['config', '--local', '--get-all', 'core.hooksPath']).stdout.trim() === 'hooks', 'more than one value');
}

console.log('\n== a deliberate setting is replaced, not silently ==');
{
  const repo = makeRepo();
  mustGit(repo, ['config', '--local', 'core.hooksPath', '.githooks']);
  const result = install(repo);
  check('the value is replaced', hooksPath(repo) === 'hooks', `got ${hooksPath(repo)}`);
  check('the replaced value is named', result.output.includes('.githooks'), result.output.trim());
}

console.log('\n== the hooks actually run, and --no-verify still skips them ==');
{
  const repo = makeRepo();
  install(repo);

  writeFileSync(join(repo, 'notes.md'), 'a changed note\n');
  mustGit(repo, ['add', 'notes.md']);
  const blocked = git(repo, ['commit', '-qm', 'should be refused']);
  check('a commit runs the pre-commit hook', blocked.status !== 0, `exit ${blocked.status}`);
  check('the hook is the thing that refused it', blocked.output.includes('stub-pre-commit-ran'), blocked.output.trim());

  const bypassed = git(repo, ['commit', '--no-verify', '-qm', 'bypassed on purpose']);
  check('git commit --no-verify goes through', bypassed.status === 0, `exit ${bypassed.status}: ${bypassed.output.trim()}`);

  const remote = mkdtempSync(join(tmpdir(), 'install-hooks-remote-'));
  mustGit(remote, ['init', '--bare', '-q']);
  mustGit(repo, ['remote', 'add', 'origin', remote]);

  const pushBlocked = git(repo, ['push', '-q', 'origin', 'main']);
  check('a push runs the pre-push hook', pushBlocked.status !== 0, `exit ${pushBlocked.status}`);
  check('the hook is the thing that refused it', pushBlocked.output.includes('stub-pre-push-ran'), pushBlocked.output.trim());

  const pushBypassed = git(repo, ['push', '--no-verify', '-q', 'origin', 'main']);
  check('git push --no-verify goes through', pushBypassed.status === 0, `exit ${pushBypassed.status}: ${pushBypassed.output.trim()}`);
  check('the branch reached the remote', git(remote, ['rev-parse', '--verify', 'main']).status === 0, 'main is not in the remote');
}

console.log('\n== outside a checkout there is nothing to configure ==');
{
  const directory = mkdtempSync(join(tmpdir(), 'install-hooks-plain-'));
  copyFileSync(INSTALLER, join(directory, 'install-hooks.mjs'));
  const result = install(directory);
  check('a directory with no git exits 0', result.status === 0, `exit ${result.status}: ${result.output.trim()}`);
  check('and says nothing', result.output.trim() === '', result.output.trim());
}

console.log('\n== installed inside another repository, it stays out of the way ==');
{
  const repo = makeRepo();
  const nested = join(repo, 'vendor', 'btc-wallet-gen');
  mkdirSync(nested, { recursive: true });
  copyFileSync(INSTALLER, join(nested, 'install-hooks.mjs'));

  const result = spawnSync(process.execPath, [join(nested, 'install-hooks.mjs')], {
    cwd: nested,
    encoding: 'utf8',
  });
  check('it exits 0', result.status === 0, `exit ${result.status}`);
  check('the surrounding repository is not touched', hooksPath(repo) === null, `got ${hooksPath(repo)}`);
}

console.log('');
if (failures.length === 0) {
  console.log(`HOOK INSTALL TESTS PASSED (${passed} checks)`);
  process.exit(0);
}
console.error(`HOOK INSTALL TESTS FAILED (${failures.length} of ${passed + failures.length})`);
for (const failure of failures) console.error(`  ${failure}`);
process.exit(1);
