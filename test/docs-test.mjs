#!/usr/bin/env node
/**
 * Checks the Markdown docs and Dockerfile against the files they describe.
 *
 * README lists the `npm test` chain and the CI jobs by hand, quotes the
 * toolchain declaration, and links to its own headings. Each of those is a
 * claim that can drift silently when a script, job or value changes, so this
 * suite compares them with package.json and .github/workflows/test.yml. It also
 * fails when the README lists a step or job that no longer exists, which is the
 * other half of the same drift.
 *
 * Run: npm run test:docs
 */

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import yaml from 'js-yaml';
import { annotateFailure } from './annotate.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const README = join(ROOT, 'README.md');
const PACKAGE = join(ROOT, 'package.json');
const WORKFLOW = join(ROOT, '.github', 'workflows', 'test.yml');

/** The lines of a `## Title` section, up to the next level-two heading. */
export function section(markdown, title) {
  const lines = markdown.split(/\r?\n/);
  const start = lines.indexOf(`## ${title}`);
  if (start === -1) throw new Error(`README has no "## ${title}" heading`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^## /.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end);
}

/**
 * Bullets after `marker`, stopping at the first paragraph; blank lines and
 * wrapped text stay inside the list. Every bullet must be an npm run step.
 */
function stepsAfter(lines, marker, label) {
  const steps = [];
  for (let i = marker + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith('- ')) {
      const match = /^- `npm run ([A-Za-z0-9:_-]+)`/.exec(line);
      if (!match) throw new Error(`${label} bullet without an npm run step: ${line}`);
      steps.push(match[1]);
      continue;
    }
    if (line.trim() === '' || /^\s/.test(line)) continue;
    break;
  }
  return steps;
}

/**
 * The steps after "The chain is:" in the Tests section, in order. A bullet that
 * is not an `npm run` step is a parse failure rather than something to skip:
 * the list is meant to be exactly the chain.
 */
export function chainSteps(markdown) {
  const lines = section(markdown, 'Tests');
  const marker = lines.findIndex((line) => line.trim() === 'The chain is:');
  if (marker === -1) throw new Error('the Tests section has no "The chain is:" line');
  return stepsAfter(lines, marker, 'chain');
}

/** The scripts listed after "The chain does not run these scripts" in Tests. */
export function nonChainSteps(markdown) {
  const lines = section(markdown, 'Tests');
  const marker = lines.findIndex((line) => line.trim() === 'The chain does not run these scripts:');
  if (marker === -1) throw new Error('the Tests section has no "The chain does not run these scripts:" line');
  return stepsAfter(lines, marker, 'non-chain');
}

/** The job names listed as bullets in the Continuous integration section. */
export function ciJobs(markdown) {
  const jobs = [];
  for (const line of section(markdown, 'Continuous integration')) {
    if (!line.startsWith('- ')) continue;
    const match = /^- \*\*([A-Za-z0-9_-]+)\*\*/.exec(line);
    if (!match) throw new Error(`CI bullet without a job name: ${line}`);
    jobs.push(match[1]);
  }
  return jobs;
}

/** The fenced Dockerfile recipe in the README, without the fence or trailing newline. */
function dockerRecipe(markdown) {
  const match = /```dockerfile\n([\s\S]*?)\n```/.exec(markdown);
  if (!match) throw new Error('README has no ```dockerfile recipe');
  return match[1].replace(/\r\n/g, '\n').trimEnd();
}

/** Every value quoted after `key:` in the README, e.g. `engines.node: ">=24.0.0"`. */
export function quotedValues(markdown, key) {
  const prefix = '`' + key + ': "';
  const values = [];
  let index = markdown.indexOf(prefix);
  while (index !== -1) {
    const start = index + prefix.length;
    const end = markdown.indexOf('"`', start);
    if (end === -1) break;
    values.push(markdown.slice(start, end));
    index = markdown.indexOf(prefix, end + 2);
  }
  return values;
}

function slug(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-');
}

/** GitHub-style heading slugs, ignoring headings inside fenced code. */
export function headingSlugs(markdown) {
  const slugs = new Set();
  const seen = new Map();
  let fenced = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const base = slug(match[2].replace(/\s+#+\s*$/, ''));
    const count = seen.get(base) ?? 0;
    slugs.add(count === 0 ? base : `${base}-${count}`);
    seen.set(base, count + 1);
  }
  return slugs;
}

/** Anchors used in `](#anchor)` links. */
export function internalAnchors(markdown) {
  return [...markdown.matchAll(/\]\(#([^)\s]+)\)/g)].map((match) => decodeURIComponent(match[1]));
}

/** Missing and extra entries, for lists that must match exactly. */
export function compareLists(actual, expected) {
  return {
    missing: expected.filter((item) => !actual.includes(item)),
    extra: actual.filter((item) => !expected.includes(item)),
  };
}

/** Turns one .dockerignore glob into a RegExp. */
function dockerignorePatternToRegExp(pattern) {
  let escaped = pattern.trim().replace(/[.+^${}()|[\]\\]/g, '\\$&');
  escaped = escaped.replace(/\?/g, '[^/]');
  escaped = escaped.replace(/\*\*\//g, '@@GLOBSTARSLASH@@');
  escaped = escaped.replace(/\*\*/g, '.*');
  escaped = escaped.replace(/\*/g, '[^/]*');
  escaped = escaped.replace(/@@GLOBSTARSLASH@@/g, '(?:.*/)?');
  return new RegExp(`^${escaped}$`);
}

/** Whether path is excluded by any .dockerignore pattern, including its parents. */
export function isDockerIgnored(path, patterns) {
  const regexes = patterns.map(dockerignorePatternToRegExp);
  const parts = path.split('/');
  for (let length = 1; length <= parts.length; length += 1) {
    const candidate = parts.slice(0, length).join('/');
    if (regexes.some((regex) => regex.test(candidate))) return true;
  }
  return false;
}

function describe(list) {
  return list.length === 0 ? 'none' : list.join(', ');
}

function main() {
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

  const readme = readFileSync(README, 'utf8');
  const pkg = JSON.parse(readFileSync(PACKAGE, 'utf8'));
  const workflow = yaml.load(readFileSync(WORKFLOW, 'utf8'));

  console.log('docs tests');

  console.log('\n== the README list is the npm test chain ==');
  {
    const listed = chainSteps(readme);
    const expected = pkg.scripts.test
      .split('&&')
      .map((step) => step.trim())
      .map((step) => {
        const match = /^npm run ([A-Za-z0-9:_-]+)$/.exec(step);
        if (!match) throw new Error(`package.json test step is not an "npm run": ${step}`);
        return match[1];
      });
    const diff = compareLists(listed, expected);
    const repeated = listed.filter((step, index) => listed.indexOf(step) !== index);
    check('every npm test step is listed', diff.missing.length === 0, `missing: ${describe(diff.missing)}`);
    check('nothing outside the chain is listed as a chain step', diff.extra.length === 0, `extra: ${describe(diff.extra)}`);
    check('no chain step is listed twice', repeated.length === 0, `repeated: ${describe(repeated)}`);
  }

  console.log('\n== every test script outside the chain is documented ==');
  {
    const chain = chainSteps(readme);
    const outside = nonChainSteps(readme);
    const testScripts = Object.keys(pkg.scripts ?? {}).filter((name) => name.startsWith('test:'));
    const missing = testScripts.filter((name) => !chain.includes(name) && !outside.includes(name));
    const unknown = outside.filter((name) => !(name in (pkg.scripts ?? {})));
    const overlap = outside.filter((name) => chain.includes(name));
    check('every test script is in the chain or listed as outside it', missing.length === 0, `missing: ${describe(missing)}`);
    check('every script listed outside the chain exists', unknown.length === 0, `unknown: ${describe(unknown)}`);
    check('a script cannot be both in and outside the chain', overlap.length === 0, `overlap: ${describe(overlap)}`);
  }

  console.log('\n== the README CI list is the workflow job list ==');
  {
    const listed = ciJobs(readme);
    const expected = Object.keys(workflow.jobs ?? {});
    const diff = compareLists(listed, expected);
    const repeated = listed.filter((job, index) => listed.indexOf(job) !== index);
    check('every workflow job is listed', diff.missing.length === 0, `missing: ${describe(diff.missing)}`);
    check('no job is listed that the workflow does not have', diff.extra.length === 0, `extra: ${describe(diff.extra)}`);
    check('no job is listed twice', repeated.length === 0, `repeated: ${describe(repeated)}`);
  }

  console.log('\n== the quoted toolchain is the declaration ==');
  {
    const pairs = [
      ['engines.node', pkg.engines?.node],
      ['packageManager', pkg.packageManager],
    ];
    for (const [key, declared] of pairs) {
      const quoted = quotedValues(readme, key);
      check(
        `README quotes ${key} as package.json declares it`,
        quoted.length > 0 && quoted.every((value) => value === declared),
        `README: ${quoted.join(', ') || '(missing)'}, package.json: ${declared}`,
      );
    }
  }

  console.log('\n== the Dockerfile is the README recipe ==');
  {
    const recipe = dockerRecipe(readme);
    const dockerfile = readFileSync(join(ROOT, 'Dockerfile'), 'utf8').replace(/\r\n/g, '\n').trimEnd();
    check(
      'the Dockerfile matches the README recipe',
      dockerfile === recipe,
      dockerfile === recipe ? '' : 'Dockerfile and README recipe differ',
    );
  }

  console.log('\n== .dockerignore covers the Docker job’s planted files ==');
  {
    const dockerignore = readFileSync(join(ROOT, '.dockerignore'), 'utf8');
    const patterns = dockerignore
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
    const planted = String(workflow.jobs?.['docker-image']?.env?.PLANTED_PATHS ?? '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const plantedStep = (workflow.jobs?.['docker-image']?.steps ?? []).find(
      (step) => step.name === 'None of the planted files reached the image',
    );
    const plantedRun = String(plantedStep?.run ?? '');

    check('the Docker job declares planted paths', planted.length > 0, 'PLANTED_PATHS is empty');
    for (const path of planted) {
      check(`${path} is ignored by .dockerignore`, isDockerIgnored(path, patterns), `${path} is not covered by .dockerignore`);
    }
    check(
      'the planted-file check loops over every planted path',
      plantedRun.includes('for path in $PLANTED_PATHS') && plantedRun.includes('if [ -e "/app/$path" ]'),
      'the in-container loop is missing',
    );
    check(
      'the planted-file check also verifies npm ci ran',
      plantedRun.includes('if [ ! -d /app/node_modules ]'),
      'the node_modules assertion is missing',
    );

    for (const required of ['**/.git', '**/node_modules', '**/.env*', '**/*.wif']) {
      check(
        `.dockerignore contains ${required}`,
        patterns.includes(required),
        `${required} is missing from .dockerignore`,
      );
    }
  }

  console.log('\n== every internal anchor resolves ==');
  {
    const documents = readdirSync(ROOT).filter((name) => name.endsWith('.md')).sort();
    for (const document of documents) {
      const text = readFileSync(join(ROOT, document), 'utf8');
      const slugs = headingSlugs(text);
      const broken = internalAnchors(text).filter((anchor) => !slugs.has(anchor));
      check(`no internal anchor in ${document} is broken`, broken.length === 0, `broken: ${describe(broken)}`);
    }
  }

  console.log('\n== the checks detect drift, not just agree with today ==');
  {
    const missing = compareLists(['a'], ['a', 'b']);
    check('a missing entry is reported', missing.missing.length === 1 && missing.missing[0] === 'b');
    const extra = compareLists(['a', 'b'], ['a']);
    check('an extra entry is reported', extra.extra.length === 1 && extra.extra[0] === 'b');
    check(
      'a second drifted occurrence is not missed',
      quotedValues('`packageManager: "npm@11.19.1"` and `packageManager: "npm@12.0.0"`', 'packageManager').length === 2,
    );
    check(
      'headings inside fenced code are not anchor targets',
      !headingSlugs('```\n## Not a heading\n```\n## Real\n').has('not-a-heading'),
    );
    check(
      'a broken anchor would be visible',
      internalAnchors('## Real\n[go](#missing)').includes('missing'),
    );
  }

  console.log('');
  if (failures.length === 0) {
    console.log(`DOCS TESTS PASSED (${passed} checks)`);
    process.exit(0);
  }
  console.error(`DOCS TESTS FAILED (${failures.length} of ${passed + failures.length})`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();