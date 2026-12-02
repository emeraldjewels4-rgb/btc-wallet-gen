#!/usr/bin/env node
/**
 * Turn the repository's hooks on after `npm install` / `npm ci`.
 *
 * Git only runs the hooks it finds under `core.hooksPath`, and a fresh clone
 * has that unset, so without this the secret scan at commit time and the
 * clean-tree check at push time exist in the repository but never run.
 * `prepare` is the one step every clone performs, so that is where the setting
 * is made.
 *
 * Deliberately narrow, because npm runs `prepare` in more places than a clone:
 *
 *   - Only in a work tree. It also runs for `npm pack`, for `npm install
 *     <folder>` and for every workspace package, and those can be a tarball, a
 *     plain copy or a directory inside someone else's repository, where
 *     `git config --local` would either fail the install or point that
 *     repository at this hooks directory.
 *   - Only at the top of the work tree it is in: a relative `core.hooksPath`
 *     written from a workspace subdirectory resolves against the surrounding
 *     repository's root, not against this package.
 *   - Local to the clone, never global, idempotent, and a value it replaces is
 *     named rather than silently overwritten.
 *
 * The escape hatches are untouched: `git commit --no-verify` and `git push
 * --no-verify` skip the hooks, which stays the way past a false positive.
 *
 * Usage:
 *   node install-hooks.mjs    # also: npm run prepare
 *
 * Exit codes: 0 configured, already configured, or nothing here to configure;
 * 1 git refused to write the setting.
 */

import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const HOOKS = 'hooks';

function git(args) {
  return spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
}

function note(message) {
  console.log(`[hooks] ${message}`);
}

// One call answers both guard questions: is this a work tree at all, and is
// this file at the top of it? Outside a repository git exits non-zero, in a
// bare repository it prints `false`, and below the top it prints the path down
// from the top - which avoids comparing two spellings of the same directory,
// and so the case-folding and symlink trouble that comes with that comparison.
const where = git(['rev-parse', '--is-inside-work-tree', '--show-prefix']);
const [inside, prefix = ''] = where.status === 0 ? where.stdout.split('\n') : [];
if (inside !== 'true' || prefix.trim() !== '') process.exit(0);

const current = git(['config', '--local', '--get', 'core.hooksPath']);
const existing = current.status === 0 ? current.stdout.trim() : '';

if (existing === HOOKS) {
  note(`core.hooksPath=${HOOKS} already set`);
  process.exit(0);
}

const set = git(['config', '--local', 'core.hooksPath', HOOKS]);
if (set.status !== 0) {
  console.error(`[hooks] could not set core.hooksPath: ${(set.stderr || '').trim()}`);
  process.exit(1);
}

if (existing) note(`replaced core.hooksPath "${existing}" with "${HOOKS}"`);
note(`core.hooksPath=${HOOKS}: a commit scans staged files, a push verifies HEAD`);
note('bypass one commit or push with --no-verify');
