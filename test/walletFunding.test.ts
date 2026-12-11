import { Interface, Transaction, Wallet, keccak256, parseEther, parseUnits } from 'ethers'
import { existsSync, fsyncSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { BROWSER_TOOLS } from '../src/main/browserMcp'
import { WalletFunding, type FundingRequest } from '../src/main/walletFunding'
import { FUNDING_ASSETS, TEST_NETWORKS, fundingNetworks } from '../src/main/walletNetworks'

vi.mock('node:fs',async importOriginal=>{const fs=await importOriginal<typeof import('node:fs')>();return {...fs,fsyncSync:vi.fn(fs.fsyncSync)}})

function setup(approve = true) {
  const dir = mkdtempSync(join(tmpdir(), 'apex-funding-')), wallet = Wallet.createRandom()
  const sign = vi.fn((transaction) => wallet.signTransaction(transaction))
  const approval = vi.fn(async () => approve)
  let receipt: any = null, transaction: any = null
  const provider = {
    getNetwork: async () => ({chainId: 1n}), getCode: async () => '0x', getBalance: async () => parseEther('1'),
    getTransactionCount: async () => 0, getFeeData: async () => ({gasPrice: 20n, maxFeePerGas: 20n, maxPriorityFeePerGas: 1n}),
    estimateGas: async () => 21000n,
    call: async () => new Interface(['function balanceOf(address) view returns(uint256)']).encodeFunctionResult('balanceOf', [100000000n]),
    broadcastTransaction: vi.fn(async (signed: string) => {
      const hash = keccak256(signed)
      const journal = JSON.parse(readFileSync(join(dir, 'test-wallet-funding.json'), 'utf8'))
      expect(journal.requests.find((record:any)=>record.hash===hash)?.status).toBe('unknown')
      return {hash}
    }),
    getTransactionReceipt: async () => receipt,
    getTransaction: async () => transaction,
    destroy: vi.fn()
  }
  const signer = {info: {address: wallet.address, portfolioUrl: ''}, signTransaction: sign}
  const factory = () => provider as any
  const service = new WalletFunding(dir, signer, approval, factory)
  const context = {conversationId: 'conversation', label: 'Test conversation', valid: () => true}
  const input: FundingRequest = {request_id: 'funding_test_001', chain_id: 1, asset: 'native', amount: '0.001', to: '0x0000000000000000000000000000000000000012', purpose: 'Test deposit'}
  return {dir, wallet, sign, approval, provider, signer, factory, service, context, input,
    receipt: (value: any) => {receipt = value}, transaction: (value: any) => {transaction = value}}
}

describe('Authorized local test funding', () => {
  it('never signs or broadcasts after a refusal and remembers the refusal', async () => {
    const t = setup(false)
    expect((await t.service.request(t.input, t.context)).status).toBe('denied')
    await t.service.request(t.input, t.context)
    expect(t.approval).toHaveBeenCalledTimes(1)
    expect(t.sign).not.toHaveBeenCalled()
    expect(t.provider.broadcastTransaction).not.toHaveBeenCalled()
  })
  it('stores the exact signed hash before broadcast and never sends twice after a transport error', async () => {
    const t = setup()
    t.provider.broadcastTransaction.mockImplementation(async () => {throw new Error('response lost after broadcast')})
    const first = await t.service.request(t.input, t.context)
    expect(first.status).toBe('unknown')
    expect(first.hash).toMatch(/^0x[0-9a-f]{64}$/)
    const restarted = new WalletFunding(t.dir, t.signer, t.approval, t.factory)
    expect((await restarted.request(t.input, t.context)).hash).toBe(first.hash)
    expect(t.sign).toHaveBeenCalledTimes(1)
    expect(t.provider.broadcastTransaction).toHaveBeenCalledTimes(1)
    await expect(restarted.request({...t.input, request_id: 'different_request'}, t.context)).rejects.toThrow('incertain')
    t.receipt({hash: first.hash, from: t.wallet.address, status: 1})
    expect((await restarted.status(t.input.request_id, t.context)).status).toBe('confirmed')
  })
  it('does not broadcast if the signed journal cannot be flushed to storage',async()=>{
    const t=setup()
    vi.mocked(fsyncSync).mockImplementationOnce(()=>{throw Error('disk sync failed')})
    await expect(t.service.request(t.input,t.context)).rejects.toThrow('disk sync failed')
    expect(t.provider.broadcastTransaction).not.toHaveBeenCalled()
  })
  it('does not broadcast when cancellation arrives during signing',async()=>{
    const t=setup(),controller=new AbortController()
    t.sign.mockImplementation(async transaction=>{const signed=await t.wallet.signTransaction(transaction);controller.abort();return signed})
    const record=await t.service.request(t.input,{...t.context,signal:controller.signal})
    expect(record.status).toBe('denied');expect(record.hash).toBeUndefined()
    expect(t.provider.broadcastTransaction).not.toHaveBeenCalled()
  })
  it('does not broadcast if the authorizing phone is revoked while signing',async()=>{
    const t=setup()
    let authorized=true
    t.approval.mockImplementation(async()=>({approved:true,valid:()=>authorized}) as any)
    t.sign.mockImplementation(async transaction=>{const signed=await t.wallet.signTransaction(transaction);authorized=false;return signed})
    const record=await t.service.request(t.input,t.context)
    expect(record.status).toBe('denied')
    expect(record.hash).toBeUndefined()
    expect(t.provider.broadcastTransaction).not.toHaveBeenCalled()
  })
  it('uses exact USDC units and includes the maximum native gas fee in approval', async () => {
    const t = setup()
    await t.service.request({...t.input, asset: 'USDC', amount: '0.000001'}, t.context)
    const transaction = Transaction.from(t.provider.broadcastTransaction.mock.calls[0][0])
    const decoder = new Interface(['function transfer(address,uint256) returns(bool)'])
    expect(decoder.decodeFunctionData('transfer', transaction.data)[1]).toBe(1n)
    expect(transaction.to?.toLowerCase()).toBe(TEST_NETWORKS[0].usdc)
    expect(transaction.value).toBe(0n)
    expect((t.approval.mock.calls as any)[0][0].maxFee).toBe('0.000000000000504 ETH')
    expect((t.approval.mock.calls as any)[0][0].transactionHash).toBe(keccak256(transaction.unsignedSerialized))
    expect((t.approval.mock.calls as any)[0][0]).toMatchObject({requestId:t.input.request_id,conversationId:'conversation',from:t.wallet.address,chainId:1})
    await expect(t.service.request({...t.input, request_id: 'too_precise', asset: 'USDC', amount: '0.0000001'}, t.context)).rejects.toThrow()
  })
  it('requires the original context and sufficient fee balance before signing', async () => {
    const t = setup()
    t.provider.getBalance = async () => parseEther('0.001')
    await expect(t.service.request(t.input, t.context)).rejects.toThrow('Solde natif')
    expect(t.approval).not.toHaveBeenCalled()
    t.provider.getBalance = async () => parseEther('1')
    const record = await t.service.request(t.input, t.context)
    await expect(t.service.status(record.request_id, {...t.context, conversationId: 'another'})).rejects.toThrow('introuvable')
    await expect(t.service.request({...t.input, request_id: 'new_invalid_context'}, {...t.context, valid: () => false})).rejects.toThrow('autorisée')
    expect(t.sign).toHaveBeenCalledTimes(1)
  })
  it('verifies actual return receipts without calling a partial return full cleanup', async () => {
    const t = setup(), record = await t.service.request(t.input, t.context)
    const hash = `0x${'ab'.repeat(32)}`
    t.transaction({from: t.input.to, to: t.wallet.address, value: 500n})
    await expect(t.service.verifyReturn(record.request_id, hash, t.context)).rejects.toThrow('non confirmé')
    t.receipt({hash, status: 1, logs: []})
    const returned = await t.service.verifyReturn(record.request_id, hash, t.context)
    expect(returned.returns).toEqual([{hash, amount: '0.0000000000000005'}])
    await t.service.verifyReturn(record.request_id, hash, t.context)
    expect(returned.returns).toHaveLength(1)
  })
  it('records one return once when verification calls run concurrently',async()=>{
    const t=setup(),record=await t.service.request(t.input,t.context),hash=`0x${'cd'.repeat(32)}`
    t.transaction({from:t.input.to,to:t.wallet.address,value:500n});t.receipt({hash,status:1,logs:[]})
    await Promise.all([t.service.verifyReturn(record.request_id,hash,t.context),t.service.verifyReturn(record.request_id,hash,t.context)])
    expect(record.returns).toHaveLength(1)
  })
  it('does not credit the same on-chain return to two funding requests for the same asset',async()=>{
    const t=setup(),first=await t.service.request(t.input,t.context)
    t.receipt({hash:first.hash,from:t.wallet.address,status:1});await t.service.status(first.request_id,t.context)
    t.provider.getTransactionCount=async()=>1
    const second=await t.service.request({...t.input,request_id:'funding_test_002'},t.context),hash=`0x${'ef'.repeat(32)}`
    t.transaction({from:t.input.to,to:t.wallet.address,value:500n});t.receipt({hash,status:1,logs:[]})
    await t.service.verifyReturn(first.request_id,hash,t.context)
    await expect(t.service.verifyReturn(second.request_id,hash,t.context)).rejects.toThrow('autre financement')
    expect(second.returns).toHaveLength(0)
  })
  it('does not attach a return to a denied request that never funded a test',async()=>{
    const t=setup(false),record=await t.service.request(t.input,t.context)
    await expect(t.service.verifyReturn(record.request_id,`0x${'ab'.repeat(32)}`,t.context)).rejects.toThrow('Aucun financement')
    expect(t.provider.broadcastTransaction).not.toHaveBeenCalled()
  })
})

describe('Public funding allowlist', () => {
  it('offers only native currency and USDC, on every network, until a token is pinned', () => {
    expect(FUNDING_ASSETS).toEqual(['native', 'USDC'])
    expect(fundingNetworks().every((network) => network.assets.join() === 'native,USDC' && !('tokens' in network))).toBe(true)
    expect((BROWSER_TOOLS.find((tool) => tool.name === 'test_wallet_request_funds')!.inputSchema.properties as any).asset.enum).toEqual(['native', 'USDC'])
  })
  it('caps native and USDC per request and refuses an abnormal RPC fee quote before approval (P3-1)', async () => {
    const t = setup()
    await expect(t.service.request({...t.input, request_id: 'native_over_cap', amount: '0.500000000000000001'}, t.context)).rejects.toThrow('Plafond dépassé : 0.5 ETH')
    await expect(t.service.request({...t.input, request_id: 'usdc_over_cap', asset: 'USDC', amount: '10000.000001'}, t.context)).rejects.toThrow('Plafond dépassé : 10000 USDC')
    t.provider.getFeeData = async () => ({gasPrice: parseUnits('201', 'gwei'), maxFeePerGas: parseUnits('201', 'gwei'), maxPriorityFeePerGas: 1n})
    await expect(t.service.request({...t.input, request_id: 'fee_over_cap'}, t.context)).rejects.toThrow('anormalement élevés')
    expect(t.approval).not.toHaveBeenCalled()
    t.provider.getFeeData = async () => ({gasPrice: 20n, maxFeePerGas: 20n, maxPriorityFeePerGas: 1n})
    expect((await t.service.request({...t.input, request_id: 'native_at_cap', amount: '0.5'}, t.context)).status).toBe('pending')
  })
})

describe('Lazy wallet code in the main process', () => {
  // Static (value) imports reachable from the main entry; `import type` and dynamic import() do not load code at startup.
  const staticGraph = (entry: string) => {
    const files = new Set<string>(), packages = new Set<string>(), queue = [resolve(entry)]
    while (queue.length) {
      const file = queue.shift()!
      if (files.has(file)) continue
      files.add(file)
      for (const match of readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s+(?!type\s)(?:[^;'"]*?\bfrom\s*)?['"]([^'"]+)['"]/gm)) {
        const spec = match[1]
        if (!spec.startsWith('.')) { packages.add(spec); continue }
        const base = resolve(dirname(file), spec), found = [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts')].find(existsSync)
        if (found) queue.push(found)
      }
    }
    return {files, packages}
  }
  it('keeps ethers out of the startup import graph: only activating the opt-in test wallet loads it', () => {
    const main = staticGraph('src/main/index.ts')
    expect(main.files.size).toBeGreaterThan(50)
    expect(main.packages).not.toContain('ethers')
    expect([...main.files].filter(file => /\/(walletFunding|testWallet)\.ts$/.test(file))).toEqual([])
    expect(main.files).toContain(resolve('src/main/walletNetworks.ts'))
    expect(staticGraph('src/main/walletFunding.ts').packages).toContain('ethers')
    expect(staticGraph('src/main/testWallet.ts').packages).toContain('ethers')
  })
})
