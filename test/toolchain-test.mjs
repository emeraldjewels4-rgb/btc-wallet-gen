#!/usr/bin/env node
/**
 * Tests for check-toolchain.mjs.
 *
 * The pass case runs the real CLI at this repository, so the committed
 * declaration is checked by the suite that ships with it. The failure cases run
 * the same CLI against a temporary package.json: a floor the running Node cannot
 * meet and an npm pin from another major. Faking the declaration rather than the
 * interpreter is what makes those failures reachable - the versions actually
 * running are the real ones in every case.
 *
 * The predicate is imported too, for the cases the CLI cannot reach without a
 * different toolchain: an exact floor, an npm pin of the same major, a missing
 * `engines`, and versions that cannot be read.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { annotateFailure } from './annotate.mjs';
import { toolchainProblems, versionBelow } from '../toolchain.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'check-toolchain.mjs');
const WORKFLOW = join(ROOT, '.github', 'workflows', 'test.yml');
const PACKAGE = join(ROOT, 'package.json');

/** [major, minor, patch] for a setup-node pin, treating a missing part as 0. */
function parsePin(value) {
  const match = /^v?(\d+)(?:\.(\d+|x))?(?:\.(\d+|x))?$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const part = (text) => (text === undefined || text === 'x' ? 0 : Number(text));
  return [Number(match[1]), part(match[2]), part(match[3])];
}

function pinText(pin) {
  return pin.join('.');
}

/** Every setup-node pin, resolved from workflow env, in workflow order. */
function setupNodePins(workflow) {
  const env = workflow?.env ?? {};
  const pins = [];
  for (const [jobName, job] of Object.entries(workflow?.jobs ?? {})) {
    for (const step of job.steps ?? []) {
      if (!String(step.uses ?? '').startsWith('actions/setup-node@')) continue;
      const raw = step.with?.['node-version'];
      if (raw === undefined) throw new Error(`${jobName}: setup-node has no node-version`);

      const text = String(raw).trim();
      const envRef = /^\$\{\{\s*env\.([A-Z0-9_]+)\s*\}\}$/.exec(text);
      let value;
      if (envRef) {
        if (!(envRef[1] in env)) throw new Error(`${jobName}: env.${envRef[1]} is not defined`);
        value = String(env[envRef[1]]);
      } else if (text.includes('${{')) {
        throw new Error(`${jobName}: unsupported node-version expression ${text}`);
      } else {
        value = text;
      }

      pins.push({ job: jobName, raw: text, value, version: parsePin(value) });
    }
  }
  return pins;
}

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

/** The CLI with GITHUB_ACTIONS controlled, since CI runs this suite with it set. */
function runCli(args, { inActions = false, script = SCRIPT } = {}) {
  const env = { ...process.env };
  if (inActions) env.GITHUB_ACTIONS = 'true';
  else delete env.GITHUB_ACTIONS;
  const result = spawnSync(process.execPath, [script, ...args], { cwd: ROOT, encoding: 'utf8', env });
  return { status: result.status, output: `${result.stdout || ''}${result.stderr || ''}` };
}

/** A file holding this repository's package.json with `patch` applied. */
function makeDeclared(patch) {
  const directory = mkdtempSync(join(tmpdir(), 'toolchain-test-'));
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const file = join(directory, 'package.json');
  writeFileSync(file, JSON.stringify({ ...pkg, ...patch }, null, 2));
  return file;
}

console.log('toolchain check tests');

console.log('\n== the committed declaration matches the toolchain running the suite ==');
{
  const result = runCli([]);
  check('the check exits 0', result.status === 0, `exit ${result.status}: ${result.output.trim()}`);
  check(
    'it names the Node it compared',
    new RegExp(`node ${process.versions.node.replace(/\./g, '\\.')} satisfies engines\\.node`).test(result.output),
    result.output.trim(),
  );
  check('and the npm major it compared', /matches packageManager npm@\d+\./.test(result.output), result.output.trim());
}

console.log('\n== a symlinked invocation still runs the check ==');
{
  // argv[1] keeps the link while the module resolves to the real file. The CLI
  // runs unconditionally, so the link must check - not exit 0 having done nothing.
  const link = join(mkdtempSync(join(tmpdir(), 'toolchain-link-')), 'check-toolchain.mjs');
  let linked = true;
  try {
    symlinkSync(SCRIPT, link);
  } catch {
    linked = false;
  }
  if (!linked) {
    console.log('  SKIP  symlinks are not permitted here, so the link case could not run');
  } else {
    const result = runCli([], { script: link });
    check('it exits 0 through the link', result.status === 0, `exit ${result.status}: ${result.output.trim()}`);
    check(
      'and it actually compared the declaration, not just exited',
      /satisfies engines\.node/.test(result.output) && /matches packageManager/.test(result.output),
      result.output.trim(),
    );
  }
}

console.log('\n== a Node below the declared floor fails ==');
{
  const result = runCli(['--package', makeDeclared({ engines: { node: '>=99.0.0' } })]);
  check('the check exits 1', result.status === 1, `exit ${result.status}: ${result.output.trim()}`);
  check(
    'it names the running Node and the floor it misses',
    result.output.includes(`node ${process.versions.node} is below engines.node >=99.0.0`),
    result.output.trim(),
  );
}

console.log('\n== an npm from a different major fails ==');
{
  const result = runCli(['--package', makeDeclared({ packageManager: 'npm@0.0.1' })]);
  check('the check exits 1', result.status === 1, `exit ${result.status}: ${result.output.trim()}`);
  check(
    'it names both majors',
    /is a different major from packageManager npm@0\.0\.1/.test(result.output),
    result.output.trim(),
  );
}

console.log('\n== a failure annotates the check when running in Actions ==');
{
  const file = makeDeclared({ engines: { node: '>=99.0.0' } });
  const withAnnotation = runCli(['--package', file], { inActions: true });
  check(
    'the same message is also an ::error:: annotation',
    withAnnotation.output.includes(`::error::node ${process.versions.node} is below engines.node >=99.0.0`),
    withAnnotation.output.trim(),
  );
  const without = runCli(['--package', file], { inActions: false });
  check(
    'and it is not printed as one outside Actions',
    !without.output.includes('::error::') && without.output.includes(`node ${process.versions.node} is below`),
    without.output.trim(),
  );
}

console.log('\n== a declaration that cannot be checked is refused, not guessed at ==');
{
  const missingPin = runCli(['--package', makeDeclared({ packageManager: undefined })]);
  check(
    'a missing packageManager is an error',
    missingPin.status === 1 && /packageManager must be "npm@X\.Y\.Z", got undefined/.test(missingPin.output),
    `exit ${missingPin.status}: ${missingPin.output.trim()}`,
  );

  const looseFloor = runCli(['--package', makeDeclared({ engines: { node: '24' } })]);
  check(
    'a floor that is not >=X.Y.Z is an error',
    looseFloor.status === 1 && /engines\.node must be a simple ">=X\.Y\.Z" floor, got "24"/.test(looseFloor.output),
    `exit ${looseFloor.status}: ${looseFloor.output.trim()}`,
  );
}

console.log('\n== a package.json that cannot be read is exit 2, not a verdict ==');
{
  const result = runCli(['--package', join(tmpdir(), 'toolchain-test-does-not-exist', 'package.json')]);
  check(
    'a missing file exits 2 and names it',
    result.status === 2 && /could not read .*package\.json/.test(result.output),
    `exit ${result.status}: ${result.output.trim()}`,
  );
}

console.log('\n== the predicate holds the boundary and the tolerance ==');
{
  const base = { engines: { node: '>=24.0.0' }, packageManager: 'npm@11.0.0' };
  const problemsFor = (overrides) => toolchainProblems({ ...base, ...overrides });

  const atFloor = problemsFor({ nodeVersion: '24.0.0', npmVersion: '11.0.0' });
  check('a toolchain exactly at the floor is accepted', atFloor.length === 0, JSON.stringify(atFloor));

  const belowFloor = problemsFor({ nodeVersion: '23.9.9', npmVersion: '11.0.0' });
  check('one patch below the floor is not', belowFloor.some((p) => /is below engines\.node/.test(p)), JSON.stringify(belowFloor));

  const newerPatch = problemsFor({ nodeVersion: '24.5.0', npmVersion: '11.99.99' });
  check('a newer patch of the pinned npm major is accepted', newerPatch.length === 0, JSON.stringify(newerPatch));

  const nextMajor = problemsFor({ nodeVersion: '24.5.0', npmVersion: '12.0.0' });
  check('the next npm major is not', nextMajor.some((p) => /different major/.test(p)), JSON.stringify(nextMajor));

  const noEngines = toolchainProblems({ packageManager: 'npm@11.0.0', nodeVersion: '24.5.0', npmVersion: '11.0.0' });
  check('a missing engines is a problem, not a pass', noEngines.length === 1, JSON.stringify(noEngines));

  const unreadable = problemsFor({ nodeVersion: 'twenty-four', npmVersion: 'latest' });
  check('versions that cannot be read are problems too', unreadable.length === 2, JSON.stringify(unreadable));
}

console.log('\n== every setup-node pin satisfies engines.node ==');
{
  const workflow = yaml.load(readFileSync(WORKFLOW, 'utf8'));
  const pkg = JSON.parse(readFileSync(PACKAGE, 'utf8'));
  const pins = setupNodePins(workflow);
  const env = workflow.env ?? {};
  const floorMatch = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(pkg.engines?.node ?? '');
  const floor = floorMatch ? floorMatch.slice(1).map(Number) : null;

  check('the workflow has setup-node pins', pins.length > 0, `${pins.length} found`);
  const unreadable = pins.filter((pin) => !pin.version);
  check(
    'every pin names a concrete version',
    unreadable.length === 0,
    unreadable.map((pin) => `${pin.job}: ${pin.raw}`).join(', '),
  );

  const notFromEnv = pins.filter((pin) => !/^\$\{\{\s*env\.[A-Z0-9_]+\s*\}\}$/.test(pin.raw));
  check(
    'every setup-node pin comes from the workflow env',
    notFromEnv.length === 0,
    notFromEnv.map((pin) => `${pin.job}: ${pin.raw}`).join(', '),
  );
  check('the shared default pin is used', pins.some((pin) => pin.raw === '${{ env.NODE_VERSION }}'));

  check('package.json declares a readable floor', floor !== null, pkg.engines?.node);
  if (floor) {
    const below = pins.filter((pin) => pin.version && versionBelow(pin.version, floor));
    check(
      'no setup-node pin is below engines.node',
      below.length === 0,
      below.map((pin) => `${pin.job}: ${pin.value} < ${pinText(floor)}`).join(', '),
    );
    check(
      'a job pins the exact engines floor',
      pins.some((pin) => pin.value === pinText(floor)),
      pins.map((pin) => `${pin.job}: ${pin.value}`).join(', '),
    );
    check(
      'NODE_FLOOR is that exact floor',
      String(env.NODE_FLOOR ?? '') === pinText(floor),
      `NODE_FLOOR=${JSON.stringify(env.NODE_FLOOR)}`,
    );
  }

  const lts = String(env.NODE_LTS ?? '');
  const ltsVersion = parsePin(lts);
  check('a job pins the current LTS', pins.some((pin) => pin.value === lts), `NODE_LTS=${JSON.stringify(env.NODE_LTS)}`);
  check('NODE_LTS is a concrete version', ltsVersion !== null, lts);
  if (floor && ltsVersion) {
    check('NODE_LTS is not below the floor', !versionBelow(ltsVersion, floor), `${lts} < ${pinText(floor)}`);
  }

  const badWorkflow = {
    env: { NODE_VERSION: '23.9.9' },
    jobs: {
      test: {
        steps: [
          {
            uses: 'actions/setup-node@test',
            with: { 'node-version': '${{ env.NODE_VERSION }}' },
          },
        ],
      },
    },
  };
  const badPin = setupNodePins(badWorkflow)[0];
  check(
    'a below-floor workflow pin would be rejected',
    floor !== null && Boolean(badPin?.version) && versionBelow(badPin.version, floor),
    `fixture ${badPin?.value}: ${badPin?.version?.join('.') ?? 'unreadable'}`,
  );

  for (const [jobName, envName] of [
    ['node-floor', 'NODE_FLOOR'],
    ['node-lts', 'NODE_LTS'],
  ]) {
    const steps = workflow.jobs?.[jobName]?.steps ?? [];
    const setup = steps.find((step) => String(step.uses ?? '').startsWith('actions/setup-node@'));
    const commands = steps.map((step) => step.run).filter(Boolean);
    check(
      `${jobName} reads env.${envName}`,
      setup?.with?.['node-version'] === `\${{ env.${envName} }}`,
      setup?.with?.['node-version'],
    );
    check(
      `${jobName} installs from the lockfile and runs the suite`,
      commands.includes('npm ci') && commands.includes('npm test'),
      commands.join('; '),
    );
  }
}

console.log('\n== usage errors are named ==');
{
  const unknown = runCli(['--nope']);
  check(
    'an unknown argument fails with the argument in the message',
    unknown.status === 1 && /unknown argument "--nope"/.test(unknown.output),
    `exit ${unknown.status}: ${unknown.output.trim()}`,
  );

  const help = runCli(['--help']);
  check('--help exits 0 and prints usage', help.status === 0 && /Usage: node check-toolchain\.mjs/.test(help.output), help.output.trim());
}

console.log('');
if (failures.length === 0) {
  console.log(`TOOLCHAIN CHECK TESTS PASSED (${passed} checks)`);
  process.exit(0);
}
console.error(`TOOLCHAIN CHECK TESTS FAILED (${failures.length} of ${passed + failures.length})`);
for (const failure of failures) console.error(`  ${failure}`);
process.exit(1);
