#!/usr/bin/env node
/**
 * Checks annotate.mjs: a failed check becomes one escaped workflow command on a
 * single line, the check name stands in when there is no detail, a suite that
 * dies is annotated too, and outside Actions nothing is printed at all.
 *
 * GITHUB_ACTIONS is read once, when the module is first imported, so a case that
 * needs a different setting runs in a child process with the variable present or
 * absent rather than trying to change it in this one.
 *
 * Run: npm run test:annotate
 */

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { annotateFailure } from './annotate.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MODULE = pathToFileURL(join(ROOT, 'test', 'annotate.mjs')).href;
const IMPORT = `import { annotateFailure } from ${JSON.stringify(MODULE)};\n`;
// What the two escape rules should produce for the same input in both fields:
// a property escapes `:` and `,` on top of the data escapes, and data escapes
// `%`, CR and LF.
const ESCAPED_LINE =
  '::error title=scan%3A keys%2C wrong::bad 50%25 key%0Asecond line';

let failures = 0;
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  PASS  ${label}`);
    return;
  }
  failures += 1;
  annotateFailure(label, detail);
  console.log(`  FAIL  ${label}${detail ? ` -> ${detail}` : ''}`);
}

function run(source, { inActions }) {
  const env = { ...process.env };
  if (inActions) env.GITHUB_ACTIONS = 'true';
  else delete env.GITHUB_ACTIONS;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
      cwd: ROOT,
      env,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

/** Source that calls annotateFailure once, with the detail left out if undefined. */
function call(name, detail) {
  const args = JSON.stringify(name) + (detail === undefined ? '' : `, ${JSON.stringify(detail)}`);
  return `${IMPORT}annotateFailure(${args});\n`;
}

const THROWS = `${IMPORT}setTimeout(() => { throw new Error('boom: bad, 50%'); }, 0);\n`;

console.log('== a failed check becomes an annotation ==');
const escaped = await run(call('scan: keys, wrong', 'bad 50% key\nsecond line'), {
  inActions: true,
});
check('the command is written to stdout', escaped.out.trim() === ESCAPED_LINE, JSON.stringify(escaped.out));
check(
  'a colon and a comma in the title are escaped',
  escaped.out.includes('title=scan%3A keys%2C wrong'),
  JSON.stringify(escaped.out),
);
check(
  'a percent sign and a newline in the detail are escaped',
  escaped.out.includes('::bad 50%25 key%0Asecond line'),
  JSON.stringify(escaped.out),
);
check(
  'the annotation stays on one line',
  escaped.out.trim().split('\n').length === 1,
  JSON.stringify(escaped.out),
);
check('an annotating run still exits 0', escaped.code === 0, `exit ${escaped.code}`);
check('nothing is written to stderr', escaped.err === '', JSON.stringify(escaped.err));

console.log('\n== every reserved character is escaped in both fields ==');
const reserved = await run(call('50%: scan\r\nkeys, wrong', 'carriage\rreturn 50%'), {
  inActions: true,
});
check(
  'a percent, CR, LF, colon and comma in the title are all escaped',
  reserved.out.trim() ===
    '::error title=50%25%3A scan%0D%0Akeys%2C wrong::carriage%0Dreturn 50%25',
  JSON.stringify(reserved.out),
);
check(
  'a carriage return in the detail is escaped',
  reserved.out.includes('::carriage%0Dreturn 50%25'),
  JSON.stringify(reserved.out),
);
const oneLine = reserved.out.trim();
check(
  'the annotation is one line, with every percent signed as an escape',
  oneLine.split('\n').length === 1 && !oneLine.includes('\r') && !/%(?![0-9A-F]{2})/.test(oneLine),
  JSON.stringify(reserved.out),
);

console.log('\n== the check name stands in for a missing detail ==');
const fallback = await run(call('only a name'), { inActions: true });
check(
  'a check with no detail repeats its name as the body',
  fallback.out.trim() === '::error title=only a name::only a name',
  JSON.stringify(fallback.out),
);
const blank = await run(call('empty detail', ''), { inActions: true });
check(
  'an empty detail repeats the check name too',
  blank.out.trim() === '::error title=empty detail::empty detail',
  JSON.stringify(blank.out),
);

console.log('\n== a suite that dies is annotated ==');
const crash = await run(THROWS, { inActions: true });
check(
  'an uncaught exception becomes an annotation',
  crash.out.includes('::error title=suite crashed before its checks finished::boom: bad, 50%25'),
  JSON.stringify(crash.out),
);
check('the crashed run still fails', crash.code === 1, `exit ${crash.code}`);
check('the stack still reaches stderr', /Error: boom: bad, 50%/.test(crash.err), JSON.stringify(crash.err));

const rejection = await run(`${IMPORT}Promise.reject(new Error('rejected boom'));\n`, {
  inActions: true,
});
check(
  'an unhandled rejection is annotated the same way',
  rejection.out.includes(
    '::error title=suite crashed before its checks finished::rejected boom',
  ),
  JSON.stringify(rejection.out),
);
check('the rejected run still fails', rejection.code === 1, `exit ${rejection.code}`);

console.log('\n== outside Actions nothing is emitted ==');
const quiet = await run(call('scan: keys, wrong', 'bad 50% key\nsecond line'), {
  inActions: false,
});
check('a local failure prints no annotation', quiet.out === '', JSON.stringify(quiet.out));
check('the local run is unaffected', quiet.code === 0, `exit ${quiet.code}`);
const quietCrash = await run(THROWS, { inActions: false });
check(
  'a local crash prints no annotation',
  !quietCrash.out.includes('::error'),
  JSON.stringify(quietCrash.out),
);
check(
  'a local crash keeps the failure and the stack',
  quietCrash.code === 1 && /Error: boom: bad, 50%/.test(quietCrash.err),
  `exit ${quietCrash.code}`,
);
const imported = await run(IMPORT, { inActions: true });
check(
  'importing the module prints nothing on its own',
  imported.out === '' && imported.code === 0,
  JSON.stringify(imported.out),
);

if (failures > 0) {
  console.error(`\nANNOTATE TESTS FAILED: ${failures} check(s) failed`);
  process.exitCode = 1;
} else {
  console.log('\nANNOTATE TESTS PASSED');
}
