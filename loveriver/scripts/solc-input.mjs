// One definition of the compiler input, used by both the build and the
// BscScan verification file. If these drift, verification fails on a bytecode
// mismatch, so they must be generated from the same place.
import { readFileSync } from 'node:fs';
import { dirname, resolve, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import solc from 'solc';

export const COMPILER_VERSION = `v${solc.version().replace(/\+commit\.([0-9a-f]+).*$/, '+commit.$1')}`;
export const EVM_VERSION = 'paris';
export const OPTIMIZER_RUNS = 200;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NODE_MODULES = resolve(ROOT, 'node_modules');

// Transitive closure of OpenZeppelin sources needed by LoverRiver.sol, so the
// standard JSON input is self-contained (no import callback, no node_modules
// at verification time) and BscScan can compile it as-is.
function ozSources() {
  const sources = {};
  const seen = new Set();
  const stack = ['@openzeppelin/contracts/token/ERC20/ERC20.sol', '@openzeppelin/contracts/access/Ownable.sol', '@openzeppelin/contracts/utils/Pausable.sol'];
  const importRe = /import\s+(?:{[^}]*}\s+from\s+)?["']([^"']+)["']/g;

  while (stack.length > 0) {
    const rel = stack.pop();
    if (seen.has(rel)) continue;
    seen.add(rel);

    const full = resolve(NODE_MODULES, rel);
    const content = readFileSync(full, 'utf8');
    sources[rel] = { content };

    let match;
    while ((match = importRe.exec(content)) !== null) {
      const imp = match[1];
      let resolved;
      if (imp.startsWith('.')) {
        const dir = rel.split('/').slice(0, -1).join('/');
        resolved = normalize(`${dir}/${imp}`).replace(/\\/g, '/');
      } else {
        resolved = imp;
      }
      if (!seen.has(resolved)) stack.push(resolved);
    }
    importRe.lastIndex = 0;
  }
  return sources;
}

export function solcInput(source) {
  return {
    language: 'Solidity',
    sources: {
      'contracts/LoverRiver.sol': { content: source },
      ...ozSources(),
    },
    settings: {
      // paris: no PUSH0/MCOPY, so the token runs on every BSC-compatible fork.
      evmVersion: EVM_VERSION,
      optimizer: { enabled: true, runs: OPTIMIZER_RUNS },
      outputSelection: {
        '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] },
      },
    },
  };
}
