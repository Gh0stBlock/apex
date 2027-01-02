import {chmodSync,existsSync,lstatSync,mkdirSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {writeJsonAtomic} from './atomicFile'

export interface ApiKeyStorage {isEncryptionAvailable():boolean;encryptString(value:string):Buffer;decryptString(value:Buffer):string}
/** Electron safeStorage uses the app's macOS Keychain-backed encryption. No plaintext fallback. */
export class ApiKeyVault {
  readonly file:string
  private directory:string
  constructor(root:string,private storage:ApiKeyStorage,private provider:'abliteration'|'experiential'|'grok'='abliteration') {this.directory=join(root,'provider-keys');this.file=join(this.directory,`${provider}.vault.json`)}
  private validId(id:string):boolean {
    const prefix=this.provider==='experiential'?'ex':this.provider==='grok'?'gr':'ab'
    return new RegExp(`^${prefix}-[a-f0-9-]{36}$`).test(id)
  }
  private load():Record<string,string> {
    mkdirSync(this.directory,{recursive:true,mode:0o700})
    if(lstatSync(this.directory).isSymbolicLink())throw Error('Dossier des clés API invalide.')
    chmodSync(this.directory,0o700)
    if(!existsSync(this.file))return {}
    const stat=lstatSync(this.file)
    if(!stat.isFile() || stat.isSymbolicLink() || stat.size>512*1024)throw Error('Coffre des clés API invalide. Il a été conservé.')
    try {
      const data=JSON.parse(readFileSync(this.file,'utf8'))
      if(data.version!==1 || !data.keys || typeof data.keys!=='object' || Array.isArray(data.keys) || Object.entries(data.keys).some(([id,v])=>!this.validId(id) || typeof v!=='string' || v.length>16384))throw Error()
      return {...data.keys}
    }catch {throw Error('Coffre des clés API illisible. Il a été conservé.')}
  }
  private write(keys:Record<string,string>):void {
    writeJsonAtomic(this.file,{version:1,keys},{durable:true})
    chmodSync(this.file,0o600)
  }
  get(id:string):string {
    if(!this.storage.isEncryptionAvailable())throw Error('Le chiffrement local des clés API est indisponible.')
    const ciphertext=this.load()[id]
    if(!ciphertext)throw Error('Ajoute une clé API à ce compte dans Réglages.')
    try {return this.storage.decryptString(Buffer.from(ciphertext,'base64'))}catch {throw Error('Impossible de déchiffrer la clé API. Reconnecte ce compte dans Réglages.')}
  }
  set(id:string,key:string):void {
    if(!this.storage.isEncryptionAvailable())throw Error('Le chiffrement local des clés API est indisponible.')
    if(!this.validId(id))throw Error('Compte API invalide.')
    const keys=this.load();keys[id]=this.storage.encryptString(key).toString('base64');this.write(keys)
  }
  remove(id:string):void {const keys=this.load();delete keys[id];this.write(keys)}
}
