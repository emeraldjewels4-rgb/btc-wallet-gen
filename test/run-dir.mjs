/**
 * A private scratch directory for one test run.
 *
 * The suites used to name their fixtures with fixed paths under the system temp
 * directory ("status-page-test-site", "summary-test-audit.jsonl", and so on). Two
 * runs on one host then shared the same path, and a run could fail with EACCES on
 * a file some other process had created, or read state another run had left
 * behind. mkdtemp gives every run a directory of its own, so none of the names
 * inside it are shared.
 *
 * The directory is left in place on purpose: like the fixed files before it, it
 * holds a failed run's fixtures to look at afterwards.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function runDir(name) {
  return mkdtempSync(join(tmpdir(), `${name}-`));
}
