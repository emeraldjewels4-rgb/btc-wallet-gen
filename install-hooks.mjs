#!/usr/bin/env node
/**
 * Turn this repository's hooks on from the install step.
 *
 * Git runs only what `core.hooksPath` points at, and a fresh clone has it unset,
 * so the hooks exist in the tree but never run. `prepare` runs on both `npm
 * install` and `npm ci`, so that is where it is set - in that clone only, never
 * globally, and a value it replaces is named rather than silently overwritten.
 *
 * Only this repository's own checkout is configured. `prepare` also runs when the
 * package is installed into another project - a vendored copy or a local-path
 * install - and there the surrounding repository is someone else's: pointing its
 * `core.hooksPath` at these hooks would put our hooks in front of their commits.
 *
 * Nothing to configure is not a failure. A source tarball, a Docker image built
 * from a `COPY` without `.git`, and a machine with no git all reach `prepare`
 * with no work tree to configure, and exiting non-zero there would fail `npm
 * install` and `npm ci` over a convenience those trees cannot use anyway.
 *
 * Usage:
 *   node install-hooks.mjs    # also: npm run prepare
 *
 * Exit codes: 0 configured, already configured, or nothing to configure - not
 * inside a work tree, or a copy that is not the root of one; 1 git refused to
 * write the setting.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const HOOKS = 'hooks';

function git(args) {
  return spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
}

// Outside a work tree there is nothing to configure and `git config --local`
// could only fail, so say that rather than surfacing git's error from the write.
// It is not an error: `prepare` runs on `npm install` and `npm ci`, and failing
// them would break every Docker image and source tarball that ships this tree
// without `.git`, where no hook could run in any case.
const top = git(['rev-parse', '--show-toplevel']);
if (top.status !== 0) {
  console.log('[hooks] leaving core.hooksPath alone: this is not a git work tree');
  process.exit(0);
}

// A copy that is not the root of the work tree sits inside someone else's
// repository - a vendored dependency or a local-path install - so its setting is
// left alone rather than pointed at these hooks. The check is done on the
// filesystem rather than by comparing git's toplevel string to ROOT: on Windows
// the two can differ in case or path separators even when they name the same
// directory, which made the installer wrongly skip a real checkout.
if (!existsSync(join(ROOT, '.git'))) {
  console.log('[hooks] leaving core.hooksPath alone: this is not the root of its own work tree');
  process.exit(0);
}

const current = git(['config', '--local', '--get', 'core.hooksPath']);
const existing = current.status === 0 ? current.stdout.trim() : '';
if (existing === HOOKS) process.exit(0);

const set = git(['config', '--local', 'core.hooksPath', HOOKS]);
if (set.status !== 0) {
  console.error(`[hooks] could not set core.hooksPath: ${(set.stderr || '').trim()}`);
  process.exit(1);
}

if (existing) console.log(`[hooks] replaced core.hooksPath "${existing}" with "${HOOKS}"`);
console.log(`[hooks] core.hooksPath=${HOOKS}: a commit scans staged files, a push verifies HEAD`);
console.log('[hooks] bypass one commit or push with --no-verify');
