// One local funding wallet. Only its public metadata may cross the renderer/engine boundary.
import { Wallet, getAddress, type TransactionRequest } from 'ethers'
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomicFile'
import type { TestWalletInfo } from '../shared/types'

interface SecretStorage {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

export class TestWalletVault {
  readonly info: TestWalletInfo

  constructor(private directory: string, private storage: SecretStorage) {
    if (!storage.isEncryptionAvailable()) throw new Error('Le chiffrement local du wallet est indisponible.')
    mkdirSync(directory, {recursive: true, mode: 0o700})
    chmodSync(directory, 0o700)
    const file = join(directory, 'test-wallet.vault.json')
    let address: string
    if (existsSync(file)) {
      const metadata = lstatSync(file)
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 8192) throw new Error('Le coffre du wallet est invalide. Il a été conservé.')
      const stored = JSON.parse(readFileSync(file, 'utf8'))
      if (stored.version !== 1 || typeof stored.ciphertext !== 'string' || typeof stored.address !== 'string') throw new Error('Format du coffre invalide. Il a été conservé.')
      const wallet = new Wallet(storage.decryptString(Buffer.from(stored.ciphertext, 'base64')))
      address = wallet.address
      if (address !== getAddress(stored.address)) throw new Error('Le coffre et son adresse ne correspondent pas. Aucun wallet n’a été remplacé.')
      chmodSync(file, 0o600)
    } else {
      const wallet = Wallet.createRandom()
      address = wallet.address
      const record = {version: 1, address, ciphertext: storage.encryptString(wallet.privateKey).toString('base64')}
      // Exclusive creation: a second process cannot replace an existing wallet.
      const descriptor = openSync(file, 'wx', 0o600)
      try { writeFileSync(descriptor, JSON.stringify(record), 'utf8'); fsyncSync(descriptor) }
      finally { closeSync(descriptor) }
    }
    this.info = {address, portfolioUrl: `https://debank.com/profile/${address}`}
    writeJsonAtomic(join(directory, 'test-wallet.public.json'), this.info, {mode: 0o400})
  }

  async signTransaction(transaction: TransactionRequest): Promise<string> {
    try {
      const file = join(this.directory, 'test-wallet.vault.json'), metadata = lstatSync(file)
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 8192) throw new Error('Coffre invalide')
      const stored = JSON.parse(readFileSync(file, 'utf8'))
      const wallet = new Wallet(this.storage.decryptString(Buffer.from(stored.ciphertext, 'base64')))
      if (wallet.address !== this.info.address || getAddress(stored.address) !== wallet.address) throw new Error('Adresse du coffre altérée')
      return await wallet.signTransaction(transaction)
    } catch { throw new Error('Signature locale impossible. Le coffre est conservé.') }
  }
}
