// The contract tests need a throwaway chain, nothing else lives in this config.
import { defineConfig } from 'hardhat/config';

const accounts = {
  mnemonic: 'test test test test test test test test test test test junk',
  count: 10,
  accountsBalance: 1000000000000000000000n, // 1000 ETH per account
};

function simulated(chainId) {
  return {
    type: 'edr-simulated',
    chainType: 'l1',
    chainId,
    accounts,
    loggingEnabled: false,
  };
}

export default defineConfig({
  networks: {
    local: simulated(31337),
  },
});
