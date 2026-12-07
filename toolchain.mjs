/**
 * The rule behind check-toolchain.mjs.
 *
 * package.json declares the toolchain in `engines.node` and `packageManager`;
 * this module says whether the running Node and npm satisfy that declaration and
 * why not. It is separate from the CLI so its tests can name an interpreter and
 * an npm version directly - the failures that matter cannot be produced by the
 * toolchain that is running them - and so the CLI is only a CLI, with nothing to
 * import-guard.
 *
 * The two failures are not the same. A Node below the floor runs the code on an
 * interpreter nobody tested, so anything from a changed API to a different error
 * message can surface. An npm from another major reads the lockfile with
 * different rules and runs install scripts differently, which is exactly the
 * class of difference a green suite on the declared toolchain cannot see.
 */

/** "v24.22.1" or "24.22.1" as [24, 22, 1], or null. */
function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value ?? '').trim());
  return match ? match.slice(1).map(Number) : null;
}

export function versionBelow(running, floor) {
  if (running[0] !== floor[0]) return running[0] < floor[0];
  if (running[1] !== floor[1]) return running[1] < floor[1];
  return running[2] < floor[2];
}

/**
 * Every reason the declared toolchain is not the running one. Empty means it is.
 *
 * `engines.node` must be a simple ">=X.Y.Z" floor and `packageManager` must name
 * npm with a full version. Only the npm major is compared: the npm bundled with
 * a Node release varies by patch, and a check that failed on that would be noise.
 */
export function toolchainProblems({ engines = {}, packageManager, nodeVersion, npmVersion }) {
  const problems = [];

  const floorMatch = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(engines.node ?? '');
  if (!floorMatch) {
    problems.push(`engines.node must be a simple ">=X.Y.Z" floor, got ${JSON.stringify(engines.node)}`);
  }
  const runningNode = parseVersion(nodeVersion);
  if (!runningNode) {
    problems.push(`could not read the running Node version from ${JSON.stringify(nodeVersion)}`);
  } else if (floorMatch) {
    const floor = floorMatch.slice(1).map(Number);
    if (versionBelow(runningNode, floor)) {
      problems.push(`node ${nodeVersion} is below engines.node ${engines.node}; use a Node that satisfies it`);
    }
  }

  const pin = /^npm@(\d+)\.(\d+)\.(\d+)$/.exec(packageManager ?? '');
  if (!pin) {
    problems.push(`packageManager must be "npm@X.Y.Z", got ${JSON.stringify(packageManager)}`);
  }
  const runningNpm = parseVersion(npmVersion);
  if (!runningNpm) {
    problems.push(`could not read the running npm version from ${JSON.stringify(npmVersion)}`);
  } else if (pin && runningNpm[0] !== Number(pin[1])) {
    problems.push(
      `npm ${npmVersion} is a different major from packageManager ${packageManager}; ` +
        'lockfile handling and install scripts differ between majors',
    );
  }

  return problems;
}
