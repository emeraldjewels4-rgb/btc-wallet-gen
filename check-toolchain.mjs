#!/usr/bin/env node
/**
 * Check the running Node and npm against the ones package.json declares.
 *
 * package.json names the toolchain in `engines.node` and `packageManager`, so a
 * Dockerfile, a CI image and a contributor all read the same answer instead of
 * guessing. A declaration is only worth having if something compares it with
 * reality: every job in this repository pins Node by hand, so without this check
 * the pin lives in the workflow and drifts from the file that says what the
 * project runs on. The rule itself lives in toolchain.mjs, which its tests import
 * directly; this file only reads the declaration, asks npm for its version, and
 * reports.
 *
 * A mismatch is reported as an Actions error annotation when GITHUB_ACTIONS is
 * set, the way test/annotate.mjs does for suite failures, so the failing check
 * names the versions on the pull request instead of only in a log.
 *
 * Usage:
 *   npm run check:toolchain
 *   node check-toolchain.mjs --package FILE   # check another declaration
 *
 * Exit codes: 0 the running toolchain satisfies the declaration; 1 it does not,
 * or an argument or the declaration itself is unusable; 2 package.json could not
 * be read or npm could not be asked for its version.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { npmRunner } from './npm-cli.mjs';
import { toolchainProblems } from './toolchain.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const IN_ACTIONS = process.env.GITHUB_ACTIONS === 'true';

function fail(message, code = 1) {
  console.error(`error: ${message}`);
  process.exit(code);
}

function usage() {
  console.log(`Usage: node check-toolchain.mjs [options]

Reads engines.node and packageManager from package.json and compares them with
the Node and npm actually running.

Options:
  --package FILE   check this package.json instead of the one beside this script
  -h, --help       show this help

engines.node must be a simple ">=X.Y.Z" floor. packageManager must name npm with
a full version; only the major is compared, because the npm bundled with a Node
release varies by patch and a check that failed on that would be noise.

Exit codes: 0 the toolchain satisfies the declaration, 1 it does not (or an
argument or the declaration is unusable), 2 package.json or npm could not be
read.`);
}

function parseArgs(argv) {
  const opts = { packagePath: join(ROOT, 'package.json') };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      usage();
      process.exit(0);
    } else if (arg === '--package') {
      const value = argv[i + 1];
      if (!value) fail('--package needs a file');
      opts.packagePath = resolve(value);
      i += 1;
    } else {
      fail(`unknown argument "${arg}" (try --help)`);
    }
  }
  return opts;
}

/** A problem, as a log line and, in Actions, an annotation on the check. */
function problem(message) {
  console.error(`error: ${message}`);
  if (IN_ACTIONS) console.error(`::error::${message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`);
}

function runningNpmVersion() {
  const npm = npmRunner();
  const result = spawnSync(npm.command, [...npm.prefix, '--version'], { encoding: 'utf8', shell: npm.shell });
  if (result.error) throw new Error(result.error.message);
  if (result.status !== 0) throw new Error(`npm --version exited ${result.status}: ${(result.stderr || '').trim()}`);
  return result.stdout.trim();
}

function main() {
  const opts = parseArgs(process.argv.slice(2));

  let pkg;
  try {
    pkg = JSON.parse(readFileSync(opts.packagePath, 'utf8'));
  } catch (error) {
    fail(`could not read ${opts.packagePath}: ${error.message}`, 2);
  }

  let npmVersion;
  try {
    npmVersion = runningNpmVersion();
  } catch (error) {
    fail(`could not ask npm for its version: ${error.message}`, 2);
  }

  const problems = toolchainProblems({
    engines: pkg.engines,
    packageManager: pkg.packageManager,
    nodeVersion: process.versions.node,
    npmVersion,
  });

  if (problems.length > 0) {
    for (const message of problems) problem(message);
    console.error('');
    console.error('This project declares the toolchain it is tested on; run it on that one.');
    process.exit(1);
  }

  console.log(`node ${process.versions.node} satisfies engines.node ${pkg.engines.node}`);
  console.log(`npm ${npmVersion} matches packageManager ${pkg.packageManager}`);
}

main();
