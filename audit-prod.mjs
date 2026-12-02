#!/usr/bin/env node
/**
 * Fail on high or critical advisories in production dependencies.
 *
 * Runs `npm audit --omit=dev` and blocks the build on every high or critical
 * advisory that is not listed in audit-allowlist.json. Development-only
 * advisories (hardhat and its tree) are out of scope: they never ship with the
 * CLI, and gating on them would make the check noisy enough to be ignored.
 *
 * The allowlist is not a silencer. An entry has to name the advisory, the
 * package, why it is accepted, and a date to look at it again, and it fails in
 * three cases of its own:
 *
 *   - the advisory is no longer reported, so the entry has rotted
 *   - the review date has passed
 *   - the entry does not name a reason
 *
 * That way an accepted risk cannot quietly become permanent.
 *
 * Usage:
 *   npm run audit:prod
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const ALLOWLIST_PATH = join(ROOT, 'audit-allowlist.json');
const BLOCKING = new Set(['high', 'critical']);

function fail(lines) {
  const text = Array.isArray(lines) ? lines : [lines];
  for (const line of text) console.error(line);
  process.exit(1);
}

function log(message) {
  console.log(message);
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

/** Run npm audit and hand back the parsed report, or die with npm's own words. */
function auditReport() {
  // npm_execpath is set whenever this runs under `npm run`, which is how CI and
  // the documented invocation both start it. Falling back to the npm binary on
  // PATH only matters for a direct `node audit-prod.mjs`.
  const viaNpm = process.env.npm_execpath;
  const isWindows = process.platform === 'win32';
  const command = viaNpm ? process.execPath : isWindows ? 'npm.cmd' : 'npm';
  const args = viaNpm
    ? [viaNpm, 'audit', '--omit=dev', '--json']
    : ['audit', '--omit=dev', '--json'];

  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    // A .cmd shim cannot be spawned without a shell on Windows; this only runs
    // when npm_execpath was absent.
    shell: !viaNpm && isWindows,
  });

  if (result.error) {
    fail([`error: could not run npm audit: ${result.error.message}`,
      'error: the gate does not pass when the audit cannot be read']);
  }

  const raw = result.stdout || '';
  let report;
  try {
    report = JSON.parse(raw);
  } catch {
    const detail = (result.stderr || raw || '').trim().split('\n').slice(-15).join('\n');
    fail(['error: npm audit did not return JSON, so the gate cannot decide',
      'error: fix the audit failure below rather than treating it as a pass',
      detail].filter(Boolean));
  }

  if (!report.vulnerabilities) {
    fail('error: npm audit report has no vulnerabilities map; refusing to pass');
  }

  return report;
}

function ghsaId(advisory) {
  const match = /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/i.exec(advisory.url || '');
  // Kept as the advisory spells it (lowercase, as GitHub shows it) so an id can
  // be pasted straight from npm audit output into the allowlist.
  if (match) return match[0];
  // Older advisories only carry npm's numeric source id.
  return advisory.source ? `npm-${advisory.source}` : null;
}

/**
 * Every advisory the audit attributes to a direct dependency, with the
 * severities npm reported. Parent packages only carry their children's names as
 * strings, so reading `via` objects avoids double-counting one advisory under
 * every package it spreads to.
 */
function advisories(report) {
  const found = new Map();
  for (const [name, vulnerability] of Object.entries(report.vulnerabilities)) {
    for (const via of vulnerability.via || []) {
      if (typeof via !== 'object' || via === null) continue;
      const id = ghsaId(via);
      const key = id || `${name}:${via.title || via.source || 'unknown'}`;
      const previous = found.get(key);
      const severity = via.severity || vulnerability.severity;
      if (previous) {
        previous.packages.add(via.name || name);
        if (BLOCKING.has(severity)) previous.severity = severity;
        continue;
      }
      found.set(key, {
        id: key,
        severity,
        title: via.title || '(no title)',
        url: via.url || '',
        range: via.range || vulnerability.range,
        packages: new Set([via.name || name]),
      });
    }
  }
  return [...found.values()];
}

function allowlist() {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8'));
  } catch (error) {
    fail(`error: cannot read audit-allowlist.json: ${error.message}`);
  }
  const entries = parsed.advisories;
  if (!Array.isArray(entries)) {
    fail('error: audit-allowlist.json must have an "advisories" array (it may be empty)');
  }
  const problems = [];
  for (const [index, entry] of entries.entries()) {
    const where = `audit-allowlist.json advisories[${index}]`;
    if (typeof entry.id !== 'string' || !entry.id.trim()) problems.push(`${where}: missing "id" (the GHSA id npm audit prints)`);
    if (typeof entry.package !== 'string' || !entry.package.trim()) problems.push(`${where}: missing "package"`);
    if (typeof entry.reason !== 'string' || entry.reason.trim().length < 30) {
      problems.push(`${where}: "reason" must explain why the advisory cannot be fixed or cannot affect this project`);
    }
    if (typeof entry.reviewBy !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(entry.reviewBy)) {
      problems.push(`${where}: "reviewBy" must be a YYYY-MM-DD date`);
    } else if (entry.reviewBy < today()) {
      problems.push(`${where}: review date ${entry.reviewBy} has passed; re-check ${entry.id} and either fix it or move the date`);
    }
  }
  if (problems.length > 0) {
    fail(['error: the audit allowlist itself is invalid:', ...problems.map((p) => `  ${p}`)]);
  }
  return entries;
}

const report = auditReport();
const found = advisories(report);
const blocking = found.filter((advisory) => BLOCKING.has(advisory.severity));
const accepted = allowlist();
const acceptedById = new Map(accepted.map((entry) => [entry.id.toLowerCase(), entry]));

const unlisted = blocking.filter((advisory) => !acceptedById.has(advisory.id.toLowerCase()));
const used = new Set(blocking.map((advisory) => advisory.id.toLowerCase()));
const rotted = accepted.filter((entry) => !used.has(entry.id.toLowerCase()));

const counts = report.metadata?.vulnerabilities || {};
log(`prod audit: npm reports high=${counts.high || 0} critical=${counts.critical || 0} ` +
  `out of ${counts.total || 0}, development dependencies excluded`);
log(`prod audit: ${blocking.length} blocking advisory(ies), ${accepted.length} allowlist entry(ies)`);

if (unlisted.length > 0) {
  const lines = ['', 'error: unpatched high or critical advisories in production dependencies:'];
  for (const advisory of unlisted) {
    lines.push(`  ${advisory.severity.toUpperCase()} ${advisory.id} ${[...advisory.packages].join(', ')}`);
    lines.push(`       ${advisory.title}`);
    if (advisory.url) lines.push(`       ${advisory.url}`);
    lines.push(`       affected: ${advisory.range}`);
  }
  lines.push('');
  lines.push('Fix by updating or overriding the dependency. If the advisory genuinely cannot');
  lines.push('affect this project, add it to audit-allowlist.json with a reason and a review');
  lines.push('date, and say why in the pull request.');
  fail(lines);
}

if (rotted.length > 0) {
  const lines = ['', 'error: allowlist entries that no longer match a blocking advisory:'];
  for (const entry of rotted) {
    lines.push(`  ${entry.id} ${entry.package} (reviewBy ${entry.reviewBy})`);
  }
  lines.push('');
  lines.push('Remove them: either the advisory is fixed or it is no longer rated high or');
  lines.push('critical, and a stale entry hides the next one that appears under the same id.');
  fail(lines);
}

for (const entry of accepted) {
  log(`prod audit: accepted ${entry.id} in ${entry.package} until ${entry.reviewBy}`);
}
log('prod audit: no unaccepted high or critical advisories in production dependencies');
