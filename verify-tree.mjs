#!/usr/bin/env node
/**
 * Verify HEAD from a clean checkout.
 *
 * Clones this repository into a temporary directory, installs exactly what the
 * committed lockfile pins, and runs the full test suite there. Nothing from the
 * working tree can influence the run - no ignored files, no uncommitted edits,
 * no existing node_modules - so a pass means the commit is self-contained.
 *
 * The clone is then checked out at HEAD's commit id and the result is asserted.
 * A clone follows whatever HEAD its source advertises, so naming the id makes
 * the verified tree explicitly the requested commit, and a clone that cannot
 * produce that commit (a shallow or partial source, say) fails loudly here
 * instead of being tested and reported as a pass.
 *
 * Usage:
 *   npm run verify:tree
 *   node verify-tree.mjs --keep    # leave the clone for inspection
 *
 * The clone path comes from the OS temp directory through node:os, never from a
 * shell string, because passing a POSIX path to git under Git Bash with
 * MSYS_NO_PATHCONV=1 makes it create a literal C:\tmp while `cd` looks elsewhere.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));

function fail(message, code = 1) {
  console.error(`error: ${message}`);
  process.exit(code);
}

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function usage() {
  console.log(`Usage: node verify-tree.mjs [options]

Clones HEAD into a temporary directory, runs "npm ci" against the committed
lockfile, then runs "npm test" there.

Options:
  --strict                 refuse to run when the working tree has changes
  --keep                   keep the clone instead of deleting it
  -h, --help               show this help

Nothing in the working tree is used: uncommitted edits, ignored files and
node_modules are all absent from the clone.

Exit codes: 0 ok, 1 usage error, 2 the clone could not be created, 3 refused by
--strict, or the code of the failing step (npm ci or npm test).`);
}

function parseArgs(argv) {
  const opts = { keep: false, strict: false };
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      usage();
      process.exit(0);
    } else if (arg === '--keep') {
      opts.keep = true;
    } else if (arg === '--strict') {
      opts.strict = true;
    } else {
      fail(`unknown argument "${arg}" (try --help)`);
    }
  }
  return opts;
}

// npm is a .cmd shim on Windows, which Node refuses to spawn without a shell.
// Prefer the npm CLI script next to the running node binary: no shell, no quoting.
function npmRunner() {
  const cli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (existsSync(cli)) {
    return { command: process.execPath, prefix: [cli], shell: false };
  }
  return {
    command: process.platform === 'win32' ? 'npm.cmd' : 'npm',
    prefix: [],
    shell: process.platform === 'win32',
  };
}

// git exports GIT_DIR and friends to hooks, and this script is the verifier the
// pre-push hook runs. An inherited GIT_DIR makes every git call below describe
// the caller's repository instead of the clone it names: `git -C <clone> status`
// with GIT_DIR set reports the source repository's index against the clone's
// worktree, which reads as a clone full of unexpected changes. Every repository
// this script touches is named explicitly, so the inherited points are dropped.
const INHERITED_GIT_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
  'GIT_NAMESPACE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
];
const ENV = { ...process.env };
for (const name of INHERITED_GIT_VARS)
  delete ENV[name];

function run(command, args, cwd, label, shell = false) {
  log(label);
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell, env: ENV });
  if (result.error) {
    log(`${label}: could not start (${result.error.message})`);
    return 2;
  }
  if (result.status !== 0) {
    log(`${label}: exited ${result.status}`);
    return result.status ?? 2;
  }
  return 0;
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: ENV });
  if (result.status !== 0) {
    fail(`git ${args.join(' ')} failed: ${(result.stderr || '').trim()}`, 2);
  }
  return result.stdout;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const npm = npmRunner();

  const dirty = git(ROOT, ['status', '--porcelain', '--untracked-files=all']).trim();
  if (dirty && opts.strict) {
    const count = dirty.split('\n').filter(Boolean).length;
    fail(
      `the working tree has ${count} uncommitted change${count === 1 ? '' : 's'}; ` +
        'commit or stash them, or run without --strict to verify HEAD anyway',
      3,
    );
  }
  if (dirty) {
    log('note: the working tree has changes; only HEAD is being verified');
  }

  // Clone this repository's objects, then check out the commit by id rather
  // than trusting the clone to land on it. HEAD is the commit under test, so
  // the id is named here and the result is compared afterwards: a clone that
  // produced anything else fails at this point rather than being tested.
  const headId = git(ROOT, ['rev-parse', 'HEAD']).trim();
  const dest = mkdtempSync(join(tmpdir(), 'treasury-verify-'));
  log(`cloning HEAD ${headId.slice(0, 7)} into ${dest}`);

  const cloneStatus = run(
    'git',
    ['clone', '--quiet', '--no-hardlinks', '--no-checkout', ROOT, dest],
    ROOT,
    'git clone',
  );
  if (cloneStatus !== 0) {
    rmSync(dest, { recursive: true, force: true });
    fail('could not clone the repository', 2);
  }

  const checkoutStatus = run('git', ['checkout', '--quiet', '--detach', headId], dest, `git checkout ${headId.slice(0, 7)}`);
  if (checkoutStatus !== 0) {
    rmSync(dest, { recursive: true, force: true });
    fail(`the clone does not contain ${headId}, so HEAD cannot be verified from it`, 2);
  }

  const clonedHead = git(dest, ['rev-parse', 'HEAD']).trim();
  if (clonedHead !== headId) {
    rmSync(dest, { recursive: true, force: true });
    fail(`the clone is at ${clonedHead}, not ${headId}; refusing to verify the wrong commit`, 2);
  }

  const head = git(dest, ['rev-parse', '--short', 'HEAD']).trim();
  const files = git(dest, ['ls-files']).split('\n').filter(Boolean).length;
  const untracked = git(dest, ['status', '--porcelain', '--untracked-files=all']).trim();
  log(`clone: HEAD ${head}, ${files} tracked files, ${untracked ? 'unexpected changes' : 'clean'}`);

  if (untracked) {
    rmSync(dest, { recursive: true, force: true });
    fail('the clone is not clean, so it does not represent the commit', 3);
  }
  if (existsSync(join(dest, '.env'))) {
    rmSync(dest, { recursive: true, force: true });
    fail('the clone contains .env, which is never committed', 3);
  }
  if (existsSync(join(dest, 'node_modules'))) {
    log('warning: the clone already has node_modules; npm ci will replace it');
  }

  let code = 0;
  try {
    code = run(npm.command, [...npm.prefix, 'ci', '--prefer-offline'], dest, 'npm ci (committed lockfile)', npm.shell);
    if (code === 0) {
      code = run(npm.command, [...npm.prefix, 'test'], dest, 'npm test (clean checkout)', npm.shell);
    }
  } finally {
    if (opts.keep) {
      log(`kept the clone at ${dest}`);
    } else {
      rmSync(dest, { recursive: true, force: true });
      log('removed the clone');
    }
  }

  if (code !== 0) {
    fail(
      `verification failed (exit ${code})` +
        (opts.keep ? '' : '; re-run with --keep to inspect the checkout'),
      code,
    );
  }

  log(`verified HEAD ${head}: the committed tree passes the full suite on its own`);
}

main();
