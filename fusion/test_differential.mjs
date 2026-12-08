#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const r = spawnSync(process.execPath, [join(ROOT, 'fusion', 'diff.mjs'), '--trials', '100', '--seed', '42'], { stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
