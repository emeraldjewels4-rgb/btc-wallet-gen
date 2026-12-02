#!/usr/bin/env node
/**
 * Report failed checks to GitHub Actions.
 *
 * A suite prints `  FAIL  name -> detail`, which only helps someone who can open
 * the job's log. A workflow command turns the same failure into an annotation:
 * it shows on the run and comes back from the checks API, so a red job names
 * what broke without the log.
 *
 * Outside Actions nothing is emitted. The FAIL line is already there, and a
 * stray `::error` in a local run would only be noise.
 *
 * A suite that dies on an exception is annotated too, because that also reddens
 * the job with no FAIL line to explain it. The stack still goes to stderr and
 * the exit status is still 1, so the log reads as it did.
 *
 * Usage:
 *   import { annotateFailure } from './annotate.mjs';
 *   annotateFailure('the check that failed', 'what was expected');
 */

const IN_ACTIONS = process.env.GITHUB_ACTIONS === 'true';

/** GitHub's escaping for command data: `%`, CR and LF. */
function escapeData(value) {
  return String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/** Property values also escape `:` and `,`, which separate a command's fields. */
function escapeProperty(value) {
  return escapeData(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

function emit(title, message) {
  console.log(`::error title=${escapeProperty(title)}::${escapeData(message)}`);
}

/** One failed check: its name becomes the annotation title, the detail its body. */
export function annotateFailure(check, detail = '') {
  if (!IN_ACTIONS) return;
  emit(check, detail || check);
}

if (IN_ACTIONS) {
  // Registered here so every suite that imports this file is covered without
  // wrapping its own top level, and only under Actions, so a local crash keeps
  // Node's default handling.
  const crash = (error) => {
    console.error(error && error.stack ? error.stack : String(error));
    emit('suite crashed before its checks finished', error && error.message ? error.message : String(error));
    process.exit(1);
  };
  process.on('uncaughtException', crash);
  process.on('unhandledRejection', crash);
}
