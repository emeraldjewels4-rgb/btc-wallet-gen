/**
 * How to spawn npm on this platform.
 *
 * npm is a .cmd shim on Windows, which Node refuses to spawn without a shell.
 * Prefer the npm CLI script next to the running node binary: no shell, no
 * quoting, and the npm belonging to the Node actually running. Shared by
 * verify-tree.mjs (which runs `npm ci` and `npm test`) and check-toolchain.mjs
 * (which asks for its version), so the Windows reasoning has one owner.
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function npmRunner() {
  const cli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (existsSync(cli)) {
    return { command: process.execPath, prefix: [cli], shell: false };
  }
  return {
    command: process.platform === 'win32' ? 'npm.cmd' : 'npm',
    prefix: [],
    shell: process.platform === 'win32',
  };
}
