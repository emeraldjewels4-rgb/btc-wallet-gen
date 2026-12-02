// The rehearsals need a throwaway chain, nothing else lives in this config: no
// contracts, no plugins, no build. It is here because `hardhat node` refuses to
// start without a config file.
//
// The mnemonic is Hardhat's standard development one and the accounts hold fake
// ether, so nothing configured here can touch real funds. It is pinned rather
// than left to the default because the suites derive the treasury key from it:
// change one without the other and the treasury key no longer matches the
// funded account, which the rehearsals would then fail.
import { defineConfig } from 'hardhat/config';

const accounts = {
  mnemonic: 'test test test test test test test test test test test junk',
  count: 10,
  accountsBalance: 1000000000000000000000n, // 1000 ETH per account
};

// One simulated network per chain the suites need: Sepolia's id for the calldata
// sender, 31337 for the refill rehearsal.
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
    sepolia: simulated(11155111),
    local: simulated(31337),
    bscTestnet: simulated(97),
  },
});
