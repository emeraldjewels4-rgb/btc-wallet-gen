#!/usr/bin/env node
/**
 * Turn this repository's hooks on from the install step.
 *
 * Git runs only what `core.hooksPath` points at, and a fresh clone has it unset,
 * so the hooks exist in the tree but never run. `prepare` runs on both `npm
 * install` and `npm ci`, so that is where it is set - in that clone only, never
 * globally, and a value it replaces is named rather than silently overwritten.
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

// A tarball, or a copy with no git, has nothing to configure.
const inside = git(['rev-parse', '--is-inside-work-tree']);
if (inside.status !== 0 || inside.stdout.trim() !== 'true') process.exit(0);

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
