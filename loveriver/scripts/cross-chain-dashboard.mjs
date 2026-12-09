// Cross-chain dashboard: LoverRiver fees + Dogecoin network stats
// Shows LoverRiver (BNB Smart Chain) fee mechanics alongside Dogecoin (DOGE) network status
// Uses direct Tatum RPC (no Freebuff integration needed)

// Import LoverRiver fee utilities
import { FEE_NUMERATOR, FEE_DENOMINATOR, FEE_FLOOR, feeFor as feeOf, netOf } from './fee.mjs'
// Import Dogecoin RPC utilities
import { doge_getInfo, doge_getBlockCount, formatDogeBalance, doge_ping } from './doge.rpc.mjs'

async function main() {
  console.log('========================================')
  console.log('  Cross-Chain Dashboard: LoverRiver + Dogecoin')
  console.log('========================================')
  console.log()

  // === LoverRiver Section ===
  console.log('--- LoverRiver (BNB Smart Chain) ---')

  // Floor constants
  const feeNumerator = FEE_NUMERATOR // 666,666
  const feeDenominator = FEE_DENOMINATOR // 100,000,000
  const feeFloor = FEE_FLOOR // 1 wei

  // Compute fee for representative amounts
  const amounts = [1n, 100n, 1000n, 10_000n]
  console.log('Fee floor (66.6666 bps) tested at various amounts:')
  for (const amt of amounts) {
    const fee = feeOf(amt)
    const net = amt - fee
    const gross = net + fee
    const floorOk = fee >= feeFloor ? '✅' : '❌'
    console.log(`  amount=${amt} wei  fee=${fee} wei  net=${net}  gross=${gross}  floor=${floorOk}`)
  }

  // Fee rate explanation
  const bps = (Number(FEE_NUMERATOR) * 10_000) / Number(FEE_DENOMINATOR)
  console.log(`  Fee rate: ${bps.toFixed(4)} bps (${FEE_NUMERATOR}/${FEE_DENOMINATOR})`)
  console.log(`  Fee floor: ${feeFloor} wei (tiny transfers yield at least 1 wei fee)`)
  console.log()

  // === Dogecoin Section ===
  console.log('--- Dogecoin (DOGE) Network ---')

  // Ping gateway
  const reachable = await doge_ping()
  console.log(`  Tatum gateway reachable: ${reachable ? '✅' : '❌'}`)

  if (reachable) {
    try {
      const blockCount = await doge_getBlockCount()
      const info = await doge_getInfo()

      console.log(`  Current block: ${blockCount}`)
      console.log(`  Protocol version: ${info.result?.protocolversion || 'N/A'}`)
      console.log(`  Connections: ${info.result?.connections || 'N/A'}`)
      console.log(`  Difficulty: ${info.result?.difficulty || 'N/A'}`)
      console.log(`  Testnet: ${info.result?.testnet || 'N/A'}`)

      // Format some sample balances
      console.log()
      console.log('  Sample balance formatting:')
      // 100,000,000 satoshis = 1 DOGE
      console.log(`    formatDogeBalance(0x64) = ${formatDogeBalance('0x64')} DOGE (100 in hex)`)
      console.log(`    formatDogeBalance(0x100000000) = ${formatDogeBalance('0x100000000')} DOGE (large hex)`)
      console.log(`    formatDogeBalance(150000000) = ${formatDogeBalance('150000000')} DOGE (1.5 decimal)`)

    } catch (error) {
      console.error('  Error fetching Dogecoin stats:', error.message.substring(0, 100))
    }
  } else {
    console.log('  (Skipping detailed stats - gateway not reachable)')
  }

  console.log()
  console.log('========================================')
  console.log('  End of Cross-Chain Dashboard')
  console.log('========================================')
}

// Run
main().catch(err => {
  console.error('Fatal error:', err)
  process.exit(1)
})