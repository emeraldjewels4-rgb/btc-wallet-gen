#!/usr/bin/env node
/**
 * Turn the repository's hooks on after `npm install` / `npm ci`.
 *
 * Git only runs the hooks it finds under `core.hooksPath`, and a fresh clone has
 * that unset, so without this the secret scan at commit time and the clean-tree
 * check at push time exist in the repository but never run. `prepare` runs after
 * both `npm install` and `npm ci`, which is the one step every clone performs, so
 * that is where the setting is made.
 *
 * Deliberately narrow:
 *
 *   - Only inside this repository's own work tree. Installed from a tarball, with
 *     no git at all, or vendored into another project (`npm` runs `prepare` for a
 *     local path install), it does nothing: pointing someone else's
 *     `core.hooksPath` at this hooks directory would put our hooks in front of
 *     their commits.
 *   - The setting is local to the clone (`git config --local`), never global.
 *   - Idempotent, and a value it replaces is named rather than silently
 *     overwritten.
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
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const HOOKS_PATH = 'hooks';
const HOOKS = ['pre-commit', 'pre-push'];

function git(args) {
  return spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
}

function real(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function note(message) {
  console.log(`[hooks] ${message}`);
}

// Outside a work tree there is nothing to configure: a tarball install, a copy,
// or a consumer of this package that has no repository of its own.
const inside = git(['rev-parse', '--is-inside-work-tree']);
if (inside.status !== 0 || inside.stdout.trim() !== 'true') process.exit(0);

// ...and only when this file sits at the top of that work tree. As a dependency
// of another project the surrounding repository is someone else's.
const top = git(['rev-parse', '--show-toplevel']);
if (top.status !== 0) process.exit(0);
if (real(top.stdout.trim()) !== real(ROOT)) process.exit(0);

const current = git(['config', '--local', '--get', 'core.hooksPath']);
const existing = current.status === 0 ? current.stdout.trim() : '';

if (existing === HOOKS_PATH) {
  note(`core.hooksPath=${HOOKS_PATH} already set`);
  process.exit(0);
}

const set = git(['config', '--local', 'core.hooksPath', HOOKS_PATH]);
if (set.status !== 0) {
  console.error(`[hooks] could not set core.hooksPath: ${(set.stderr || '').trim()}`);
  process.exit(1);
}

if (existing) note(`replaced core.hooksPath "${existing}" with "${HOOKS_PATH}"`);

const missing = HOOKS.filter((hook) => !existsSync(join(ROOT, HOOKS_PATH, hook)));
if (missing.length > 0) {
  // The setting is still useful - a hook added later is picked up without
  // another install - so this is reported, not failed: a checkout without the
  // directory is odd, but breaking the install over it is not worth it.
  note(`core.hooksPath=${HOOKS_PATH} set, but ${missing.join(', ')} is missing from ${HOOKS_PATH}/`);
  process.exit(0);
}

note(`core.hooksPath=${HOOKS_PATH}: a commit scans staged files, a push verifies HEAD`);
note('bypass one commit or push with --no-verify');
