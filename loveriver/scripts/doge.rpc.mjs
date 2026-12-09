// Dogecoin RPC helper using a Tatum gateway (no Freebuff integration needed).
// Set TATUM_DOGE_RPC_URL to the gateway URL, including its key.
// All functions use JSON-RPC over POST with application/json content type.

const TATUM_DOGE_API = process.env.TATUM_DOGE_RPC_URL?.trim();

function rpcUrl() {
  if (!TATUM_DOGE_API) {
    throw new Error('TATUM_DOGE_RPC_URL is not set');
  }
  return TATUM_DOGE_API;
}

export async function doge_getInfo() {
  // Returns: {
  //   version: number,
  //   protocolversion: number,
  //   blocks: number,
  //   connections: number,
  //   proxy: string|null,
  //   difficulty: number,
  //   testnet: boolean,
  //   keypoololdest: number,
  //   keypoolsize: number,
  //   unlocked_until: number,
  //  _errors: any[]
  // }
  const response = await fetch('rpcUrl()', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method: 'doge_getInfo',
      params: []
    }),
  })

  if (!response.ok) {
    const text = await response.text()
    throw new Error(`Tatum Dogecoin RPC ${response.status}: ${text}`)
  }

  return response.json()
}

export async function doge_getBalance(address) {
  // Returns: string (hex-encoded quantity of DOGE in wei/DOGE units)
  // Example: "100000000" = 100 DOGE (8 decimal places)
  if (!address || !address.startsWith('D')) {
    throw new Error(`Invalid Dogecoin address: ${address}`)
  }

  const response = await fetch('rpcUrl()', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method: 'doge_getBalance',
      params: [address],
    }),
  })

  if (!response.ok) {
    const text = await response.text()
    throw new Error(`Tatum Dogecoin RPC ${response.status}: ${text}`)
  }

  return response.json()
}

export async function doge_getBlockCount() {
  // Returns: number (current block height)
  const response = await fetch('rpcUrl()', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method: 'doge_getBlockCount',
      params: [],
    }),
  })

  if (!response.ok) {
    const text = await response.text()
    throw new Error(`Tatum Dogecoin RPC ${response.status}: ${text}`)
  }

  const data = await response.json()
  return parseInt(data.result) || 0
}

// Convenience: format Dogecoin balance from raw integer to human-readable DOGE
// Accepts either: hex string (as returned by doge_getBalance RPC, e.g. "0x64" or "0x100000000")
// Or decimal string (e.g. "100" or "100000000")
// 1 DOGE = 100_000_000 (1e8) satoshis (8 decimal places)
export function formatDogeBalance(rawBalance) {
  const s = String(rawBalance)
  // If has 0x/0X prefix, treat as hex
  if (s.startsWith('0x') || s.startsWith('0X')) {
    const raw = BigInt(s)
    if (raw === 0n) return '0.00000000'
    const divisor = 100_000_000n
    const integer = raw / divisor
    const remainder = raw % divisor
    const decimal = String(remainder).padStart(8, '0')
    return integer + '.' + decimal
  }
  // Otherwise, try as decimal integer
  try {
    const raw = BigInt(s)
    if (raw === 0n) return '0.00000000'
    const divisor = 100_000_000n
    const integer = raw / divisor
    const remainder = raw % divisor
    const decimal = String(remainder).padStart(8, '0')
    return integer + '.' + decimal
  } catch {
    // Fallback: treat as hex without prefix
    const clean = s.replace('0x', '').replace('0X', '')
    const raw = BigInt('0x' + clean)
    if (raw === 0n) return '0.00000000'
    const divisor = 100_000_000n
    const integer = raw / divisor
    const remainder = raw % divisor
    const decimal = String(remainder).padStart(8, '0')
    return integer + '.' + decimal
  }
}

// Convenience: quick check if Dogecoin RPC is reachable
export async function doge_ping() {
  try {
    await doge_getBlockCount()
    return true
  } catch {
    return false
  }
}