// Explicitly approved ETH/native-USDC funding, plus the pinned ERC-20 allowlist in walletNetworks.ts. No arbitrary calls or private-key export.
import { FetchRequest, Interface, JsonRpcProvider, Transaction, formatEther, formatUnits, getAddress, keccak256, parseUnits, type TransactionLike, type TransactionRequest } from 'ethers'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomicFile'
import type { TestWalletInfo } from '../shared/types'
import type {FundingAuthorization,FundingPreview} from './fundingApprovals'
import {EXTRA_TOKENS, TEST_NETWORKS, USDC_MAX_PER_REQUEST, type FundingAsset} from './walletNetworks'

const extraToken = (chainId: number, asset: unknown) => EXTRA_TOKENS.find((token) => token.chainId === chainId && token.symbol === asset)
/** ERC-20 contract and decimals of an asset on a network; undefined for the native currency. */
function erc20(network: typeof TEST_NETWORKS[number], asset: string): {address: string; decimals: number} | undefined {
  if (asset === 'native') return undefined
  if (asset === 'USDC') return {address: network.usdc, decimals: 6}
  const extra = extraToken(network.id, asset)
  if (!extra) throw new Error('Actif non pris en charge sur ce réseau. Consulte test_wallet_info.')
  return extra
}
const token = new Interface(['function transfer(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)', 'event Transfer(address indexed from,address indexed to,uint256 value)'])
type Status = 'denied' | 'unknown' | 'pending' | 'confirmed' | 'failed'
export interface FundingRequest { request_id: string; chain_id: number; asset: FundingAsset; amount: string; to: string; purpose: string }
interface FundingRecord extends FundingRequest { owner: string; status: Status; hash?: string; createdAt: number; returns: {hash: string; amount: string}[] }
export interface FundingContext { conversationId: string; label: string; valid: () => boolean; signal?: AbortSignal }
interface Signer {info: TestWalletInfo; signTransaction(transaction: TransactionRequest): Promise<string>}

export class WalletFunding {
  private records: FundingRecord[]
  private busy = false
  private file: string
  constructor(directory: string, private signer: Signer, private approve: (preview: FundingPreview, valid: () => boolean, signal?: AbortSignal) => Promise<boolean|FundingAuthorization>, private providerFor = (network: typeof TEST_NETWORKS[number]): JsonRpcProvider => {
    const request = new FetchRequest(network.rpc); request.timeout = 15000
    return new JsonRpcProvider(request, undefined, {batchMaxCount: 1})
  }) {
    this.file = join(directory, 'test-wallet-funding.json')
    if (existsSync(this.file)) {
      const metadata = lstatSync(this.file)
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 4 * 1024 * 1024) throw new Error('Journal des financements invalide. Aucun remplacement.')
      const stored = JSON.parse(readFileSync(this.file, 'utf8'))
      if (stored.version !== 1 || !Array.isArray(stored.requests) || !stored.requests.every((record: any) => record && typeof record.request_id === 'string' && typeof record.owner === 'string' && TEST_NETWORKS.some((network) => network.id === record.chain_id) && ['denied', 'unknown', 'pending', 'confirmed', 'failed'].includes(record.status) && Array.isArray(record.returns))) throw new Error('Journal des financements invalide. Aucun remplacement.')
      this.records = stored.requests
    } else this.records = []
  }
  private save(): void {
    writeJsonAtomic(this.file, {version: 1, requests: this.records}, {durable: true})
  }
  private network(id: number) {
    const network = TEST_NETWORKS.find((network) => network.id === id)
    if (!network) throw new Error('Réseau non pris en charge. Consulte test_wallet_info.')
    return network
  }
  private owned(id: string, context: FundingContext): FundingRecord {
    if (!context.valid() || context.signal?.aborted) throw new Error('Conversation non autorisée')
    const record = this.records.find((record) => record.request_id === id && record.owner === context.conversationId)
    if (!record) throw new Error('Financement introuvable dans cette conversation')
    return record
  }
  async request(input: FundingRequest, context: FundingContext): Promise<FundingRecord> {
    if (!context.valid() || context.signal?.aborted) throw new Error('Conversation non autorisée')
    if (typeof input.request_id !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(input.request_id)) throw new Error('Utilise un request_id unique et conserve-le pour ce prélèvement.')
    const network = this.network(input.chain_id)
    const listed = EXTRA_TOKENS.filter((token) => token.symbol === input.asset), extra = extraToken(network.id, input.asset)
    if (listed.length && !extra) throw new Error(`${input.asset} n'est disponible que sur ${listed.map((token) => `${TEST_NETWORKS.find((other) => other.id === token.chainId)?.name} (chain ${token.chainId})`).join(', ')}. Aucun prélèvement sur ${network.name}.`)
    if ((!['native', 'USDC'].includes(input.asset) && !extra) || typeof input.amount !== 'string' || !/^(?:0|[1-9]\d{0,12})(?:\.\d{1,18})?$/.test(input.amount)) throw new Error('Montant ou actif invalide')
    const decimals = input.asset === 'native' ? 18 : extra ? extra.decimals : 6, amount = parseUnits(input.amount, decimals)
    if (extra && amount > parseUnits(extra.maxPerRequest, extra.decimals)) throw new Error(`Plafond dépassé : ${extra.maxPerRequest} ${extra.symbol} maximum par demande.`)
    const ceiling = input.asset === 'native' ? network.maxNative : input.asset === 'USDC' ? USDC_MAX_PER_REQUEST : undefined
    if (ceiling && amount > parseUnits(ceiling, decimals)) throw new Error(`Plafond dépassé : ${ceiling} ${input.asset === 'native' ? network.currency : input.asset} maximum par demande.`)
    if (amount <= 0n || typeof input.purpose !== 'string' || input.purpose.trim().length < 3 || input.purpose.length > 240) throw new Error('Montant positif et objectif de test requis')
    const to = getAddress(input.to)
    if (/^0x0{40}$/i.test(to) || to === this.signer.info.address) throw new Error('Adresse de wallet de test distincte requise')
    const request: FundingRequest = {request_id: input.request_id, chain_id: network.id, asset: input.asset, to, amount: formatUnits(amount, decimals), purpose: input.purpose.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\u2014/g, '-')}
    const previous = this.records.find((record) => record.request_id === request.request_id)
    if (previous) {
      if (previous.owner !== context.conversationId || ['chain_id', 'asset', 'amount', 'to', 'purpose'].some((key) => (previous as any)[key] !== (request as any)[key])) throw new Error('Identifiant déjà utilisé pour une autre demande')
      return previous // Never authorize or send a second transfer for the same request.
    }
    if (this.busy || this.records.some((record) => record.chain_id === network.id && ['unknown', 'pending'].includes(record.status))) throw new Error('Financement en cours ou incertain. Vérifie son reçu avant toute autre demande.')
    const provider = this.providerFor(network)
    this.busy = true
    try {
      if ((await provider.getNetwork()).chainId !== BigInt(network.id)) throw new Error('Réseau RPC incorrect')
      if (await provider.getCode(to) !== '0x') throw new Error('Le destinataire doit être un wallet de test, pas un contrat.')
      const from = this.signer.info.address
      const [balance, nonce, fees] = await Promise.all([provider.getBalance(from), provider.getTransactionCount(from, 'pending'), provider.getFeeData()])
      const contract = erc20(network, input.asset)?.address // USDC or an allowlisted token; undefined for native.
      const transaction: TransactionRequest = {chainId: network.id, nonce, to: contract ?? to, value: contract ? 0n : amount, ...(contract ? {data: token.encodeFunctionData('transfer', [to, amount])} : {})}
      if (contract) {
        const available = token.decodeFunctionResult('balanceOf', await provider.call({to: contract, data: token.encodeFunctionData('balanceOf', [from])}))[0] as bigint
        if (available < amount) throw new Error(`Solde ${input.asset} insuffisant dans le wallet partagé.`)
      }
      const gas = (await provider.estimateGas({...transaction, from})) * 120n / 100n
      const gasPrice = fees.maxFeePerGas ?? fees.gasPrice
      if (!gasPrice || gas <= 0n) throw new Error('Frais réseau indisponibles')
      if (gasPrice > parseUnits(network.maxFeeGwei, 'gwei') || (fees.maxPriorityFeePerGas ?? 0n) > gasPrice) throw new Error(`Frais réseau anormalement élevés (plafond ${network.maxFeeGwei} gwei). Aucun prélèvement.`)
      transaction.gasLimit = gas
      if (fees.maxFeePerGas) { transaction.maxFeePerGas = fees.maxFeePerGas; transaction.maxPriorityFeePerGas = fees.maxPriorityFeePerGas ?? 0n }
      else transaction.gasPrice = gasPrice
      if (balance < (input.asset === 'native' ? amount : 0n) + gas * gasPrice) throw new Error('Solde natif insuffisant pour le montant et les frais maximum.')
      if (!context.valid() || context.signal?.aborted) throw new Error('Demande annulée avant autorisation')
      // Bind authorization to every serialized transaction field, not just its display label.
      Object.freeze(transaction)
      // This transaction is assembled locally above from concrete strings and bigints, never ENS or promises.
      const transactionHash=keccak256(Transaction.from(transaction as TransactionLike<string>).unsignedSerialized)
      const approval = await this.approve({requestId:request.request_id,conversationId:context.conversationId,context: context.label, network: `${network.name} (mainnet)`,chainId:network.id, asset: input.asset === 'native' ? network.currency : input.asset, ...(extra ? {tokenContract: extra.address} : {}), amount: request.amount,from, to, purpose: request.purpose, maxFee: `${formatEther(gas * gasPrice)} ${network.currency}`,transactionHash}, context.valid, context.signal)
      const approved=typeof approval==='boolean'?approval:approval.approved
      const valid=()=>{try{return context.valid() && !context.signal?.aborted && (typeof approval==='boolean' || approval.valid())}catch{return false}}
      const record: FundingRecord = {...request, owner: context.conversationId, status: 'denied', createdAt: Date.now(), returns: []}
      if (!approved || !valid()) { this.records.push(record); this.save(); return record }
      const signed = await this.signer.signTransaction(transaction)
      if (!valid()) { this.records.push(record); this.save(); return record }
      record.hash = keccak256(signed); record.status = 'unknown'
      this.records.push(record); this.save() // Durable hash before any possible broadcast.
      if(!valid()) {delete record.hash;record.status='denied';this.save();return record}
      try {
        const sent = await provider.broadcastTransaction(signed)
        if (sent.hash.toLowerCase() !== record.hash.toLowerCase()) throw new Error('RPC hash mismatch')
        record.status = 'pending'; this.save()
      } catch { return record } // A throw is not proof that no transfer was broadcast.
      return record
    } finally { provider.destroy(); this.busy = false }
  }
  async status(id: string, context: FundingContext): Promise<FundingRecord> {
    const record = this.owned(id, context)
    if (!record.hash || !['unknown', 'pending'].includes(record.status)) return record
    const provider = this.providerFor(this.network(record.chain_id))
    try {
      if ((await provider.getNetwork()).chainId !== BigInt(record.chain_id)) throw new Error('Réseau RPC incorrect')
      const receipt = await provider.getTransactionReceipt(record.hash)
      if (receipt && receipt.hash.toLowerCase() === record.hash.toLowerCase() && getAddress(receipt.from) === this.signer.info.address && receipt.status !== null) {
        record.status = receipt.status === 1 ? 'confirmed' : 'failed'; this.save()
      }
      return record
    } finally { provider.destroy() }
  }
  async verifyReturn(id: string, hash: string, context: FundingContext): Promise<FundingRecord> {
    const record = this.owned(id, context), network = this.network(record.chain_id)
    if(!record.hash || record.status==='denied' || record.status==='failed')throw new Error('Aucun financement envoyé à rapprocher de ce retour.')
    if (!/^0x[a-fA-F0-9]{64}$/.test(hash)) throw new Error('Hash de transaction requis')
    if (record.returns.some((returned) => returned.hash.toLowerCase() === hash.toLowerCase())) return record
    const contract = erc20(network, record.asset) // Only Transfer logs from this exact contract count.
    const provider = this.providerFor(network)
    try {
      if ((await provider.getNetwork()).chainId !== BigInt(network.id)) throw new Error('Réseau RPC incorrect')
      const [transaction, receipt] = await Promise.all([provider.getTransaction(hash), provider.getTransactionReceipt(hash)])
      if (!transaction || !receipt || receipt.status !== 1 || receipt.hash.toLowerCase() !== hash.toLowerCase()) throw new Error('Retour non confirmé : aucun reçu de succès.')
      let returned = 0n
      if (!contract) {
        if (getAddress(transaction.from) === record.to && transaction.to && getAddress(transaction.to) === this.signer.info.address) returned = transaction.value
      } else for (const log of receipt.logs) {
        if (getAddress(log.address) !== getAddress(contract.address)) continue
        const event = token.parseLog({topics: [...log.topics], data: log.data})
        if (event?.name === 'Transfer' && getAddress(event.args[0]) === record.to && getAddress(event.args[1]) === this.signer.info.address) returned += event.args[2] as bigint
      }
      if (returned <= 0n) throw new Error('Le reçu ne prouve pas un retour vers le wallet partagé.')
      if(!context.valid() || context.signal?.aborted)throw new Error('Vérification annulée.')
      const credited=this.records.find(other=>other.chain_id===record.chain_id && other.asset===record.asset && other.returns.some(returned=>returned.hash.toLowerCase()===hash.toLowerCase()))
      if(credited){if(credited===record)return record;throw new Error('Ce retour a déjà été rapproché d’un autre financement.')}
      record.returns.push({hash, amount: formatUnits(returned, contract?.decimals ?? 18)})
      this.save()
      return record // A verified partial return is not a claim that every test position is closed.
    } finally { provider.destroy() }
  }
}
