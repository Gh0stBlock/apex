// Test-wallet networks and assets. No ethers import: the tool list and session instructions read these at
// startup, while the signing and RPC code (walletFunding.ts, testWallet.ts) loads only when the module is on.

// Circle canonical contract snapshot, verified 2026-10-16:
// https://developers.circle.com/stablecoins/usdc-contract-addresses
// maxNative: hard per-request ceiling for the native asset. maxFeeGwei: sanity cap on the RPC's fee quote, so a
// misconfigured or hostile RPC can never make one test transfer burn the shared wallet in gas.
export const TEST_NETWORKS = [
  {id: 1, name: 'Ethereum', currency: 'ETH', rpc: 'https://ethereum-rpc.publicnode.com', usdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', maxNative: '0.5', maxFeeGwei: '200'},
  {id: 42161, name: 'Arbitrum', currency: 'ETH', rpc: 'https://arb1.arbitrum.io/rpc', usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', maxNative: '0.5', maxFeeGwei: '50'},
  {id: 8453, name: 'Base', currency: 'ETH', rpc: 'https://mainnet.base.org', usdc: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', maxNative: '0.5', maxFeeGwei: '50'},
  {id: 10, name: 'Optimism', currency: 'ETH', rpc: 'https://mainnet.optimism.io', usdc: '0x0b2c639c533813f4aa9d7837caf62653d097ff85', maxNative: '0.5', maxFeeGwei: '50'},
  {id: 999, name: 'HyperEVM', currency: 'HYPE', rpc: 'https://rpc.hyperliquid.xyz/evm', usdc: '0xb88339cb7199b77e23db6e890353e22632ba630f', maxNative: '25', maxFeeGwei: '1000'}
] as const
/** Hard per-request ceiling for USDC on every network. */
export const USDC_MAX_PER_REQUEST = '10000'
// Extra ERC-20 assets, each pinned to one network and one contract, with its own decimals and a hard
// per-request cap. Adding a token is one reviewed line here; nothing else names a contract.
// Example: {chainId: 42161, symbol: 'TKN', address: '0x…', decimals: 18, maxPerRequest: '1000'}
export const EXTRA_TOKENS: readonly {chainId: number; symbol: string; address: string; decimals: number; maxPerRequest: string}[] = []
export type FundingAsset = 'native' | 'USDC' | typeof EXTRA_TOKENS[number]['symbol']
/** Every asset the request tool accepts; extra tokens are further restricted to their own network. */
export const FUNDING_ASSETS: readonly FundingAsset[] = ['native', 'USDC', ...new Set(EXTRA_TOKENS.map((token) => token.symbol))]
/** One line describing the extra tokens, for tool descriptions and session instructions. */
export const EXTRA_TOKEN_SUMMARY = EXTRA_TOKENS.map((token) => `${token.symbol} on ${TEST_NETWORKS.find((network) => network.id === token.chainId)?.name} (chain ${token.chainId}) only, contract ${token.address}, max ${token.maxPerRequest} per request`).join('; ')
/** Public network list for test_wallet_info, with each extra token's contract, decimals and cap. */
export function fundingNetworks() {
  return TEST_NETWORKS.map(({id, name, currency}) => {
    const tokens = EXTRA_TOKENS.filter((token) => token.chainId === id).map(({symbol, address, decimals, maxPerRequest}) => ({symbol, address, decimals, maxPerRequest}))
    const limits = TEST_NETWORKS.find((network) => network.id === id)!
    return {id, name, currency, assets: ['native', 'USDC', ...tokens.map((token) => token.symbol)], maxPerRequest: {native: limits.maxNative, USDC: USDC_MAX_PER_REQUEST}, ...(tokens.length ? {tokens} : {})}
  })
}
