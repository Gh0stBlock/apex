// Shared life cycle of API-key accounts (Abliteration, Experiential): a separate account with its own encrypted
// key, metadata checks and process-only settings. No global auth or provider writes.
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {providerOf,type Account,type ModelOption} from '../shared/types'
import type {Store} from './store'
import type {ApiKeyVault} from './apiKeyVault'

export interface ApiKeyAccountDeps {store:Store;vault:ApiKeyVault;changed:()=>void;ensureProfile:(dir:string)=>unknown;fetch?:typeof fetch}
export interface ApiKeyAccountInput {label:string;letter:string;color:string;apiKey:string}
export interface ApiKeyMetadata {models:ModelOption[];apiBalance?:Account['apiBalance'];apiKeyLimits?:Account['apiKeyLimits']}
export class ApiKeyServiceError extends Error {constructor(readonly status:number,message:string){super(message)}}
export class ModelsUnavailable extends Error {}

/** `name` labels accounts and errors. Unlisted refused statuses read "<name> ne peut pas vérifier ce compte pour le moment."
 *  `cleared` lists the account fields reset when the key is missing, refused or logged out. */
export interface ApiKeyProvider {
  provider:'abliteration'|'experiential';name:string;idPrefix:string;origin:string;timeoutMs:number;maxResponseBytes:number
  statusMessages:Record<number,string>;cleared:Partial<Account>
}

export abstract class ApiKeyAccounts {
  protected revisions=new Map<string,number>()
  private refreshing=new Map<string,Promise<void>>()
  protected changingKeys=new Set<string>()
  constructor(protected deps:ApiKeyAccountDeps,private service:ApiKeyProvider){}
  protected abstract metadata(key:string):Promise<ApiKeyMetadata>
  protected abstract apply(id:string,metadata:ApiKeyMetadata):void

  protected account(id:string):Account {const a=this.deps.store.account(id);if(!a || providerOf(a)!==this.service.provider)throw Error(`Compte ${this.service.name} introuvable.`);return a}
  protected async read(path:string,key:string):Promise<any> {
    const {name,origin,timeoutMs,maxResponseBytes,statusMessages}=this.service
    let response:Response
    try {response=await (this.deps.fetch ?? fetch)(`${origin}${path}`,{headers:{Authorization:`Bearer ${key}`,Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(timeoutMs)})}
    catch {throw Error(`${name} est injoignable. Réessaie dans quelques instants.`)}
    if(!response.ok) {
      // Never expose response bodies, keys or intermediary diagnostics through IPC.
      void response.body?.cancel().catch(()=>undefined)
      throw new ApiKeyServiceError(response.status,statusMessages[response.status] ?? `${name} ne peut pas vérifier ce compte pour le moment.`)
    }
    const reader=response.body?.getReader();if(!reader)throw Error(`Réponse ${name} vide.`)
    let size=0,body='';const decoder=new TextDecoder()
    try {while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>maxResponseBytes)throw Error();body+=decoder.decode(value,{stream:true})}body+=decoder.decode();return JSON.parse(body)}
    catch {void reader.cancel().catch(()=>undefined);throw Error(`Réponse ${name} illisible.`)}
  }
  protected async createAccount(input:ApiKeyAccountInput,parseKey:(value:unknown)=>string,defaults:(metadata:ApiKeyMetadata)=>Pick<Account,'defaultModel'|'defaultEffort'>):Promise<Account> {
    const {provider,name,idPrefix}=this.service
    const key=parseKey(input.apiKey),metadata=await this.metadata(key),id=`${idPrefix}-${randomUUID()}`,configDir=join(this.deps.store.dir,'profiles',id)
    const problems=this.deps.ensureProfile(configDir)
    if(Array.isArray(problems) && problems.length)throw Error(`Impossible de préparer le profil ${name}.`)
    this.deps.vault.set(id,key)
    const account:Account={id,provider,kind:'profile',configDir,label:input.label.trim().slice(0,100)||name,letter:(input.letter.trim()[0]||name[0]).toUpperCase(),color:input.color,loggedIn:true,checkedAt:Date.now(),subscriptionType:'API',...metadata,...defaults(metadata)}
    this.deps.store.state.accounts.push(account);this.deps.store.save();this.deps.changed();return account
  }
  protected async replaceKey(id:string,value:unknown,parseKey:(value:unknown)=>string):Promise<void> {
    if(this.changingKeys.has(id))throw Error('Une vérification de clé est déjà en cours pour ce compte.')
    const account=this.account(id),key=parseKey(value),revision=(this.revisions.get(id)??0)+1;this.revisions.set(id,revision)
    this.changingKeys.add(id)
    try {
      const metadata=await this.metadata(key)
      if(this.revisions.get(id)!==revision || this.deps.store.account(id)!==account)throw Error('Le compte a changé. Recommence la connexion.')
      this.deps.vault.set(id,key);this.apply(id,metadata);this.deps.changed()
    }finally {this.changingKeys.delete(id)}
  }
  check(id:string):Promise<void> {
    const pending=this.refreshing.get(id);if(pending)return pending
    const task=this.checkOnce(id).finally(()=>{if(this.refreshing.get(id)===task)this.refreshing.delete(id)});this.refreshing.set(id,task);return task
  }
  private async checkOnce(id:string):Promise<void> {
    const a=this.account(id),revision=this.revisions.get(id)??0
    const current=()=>this.deps.store.account(id)===a && (this.revisions.get(id)??0)===revision
    let key:string
    try {key=this.deps.vault.get(id)}catch(error) {
      if(current()){this.deps.store.patchAccount(id,{loggedIn:false,error:(error as Error).message,checkedAt:Date.now(),...this.service.cleared});this.deps.changed()}
      return
    }
    try {const metadata=await this.metadata(key);if(!current())return;this.apply(id,metadata)}
    catch(error) {
      if(!current())return
      this.deps.store.patchAccount(id,{error:(error as Error).message,checkedAt:Date.now(),...this.service.cleared,...(error instanceof ModelsUnavailable?{models:[]}:{}),...(error instanceof ApiKeyServiceError && [401,403].includes(error.status)?{loggedIn:false}:{})})
    }
    this.deps.changed()
  }
  logout(id:string):void {
    this.account(id);this.revisions.set(id,(this.revisions.get(id)??0)+1);this.deps.vault.remove(id)
    this.deps.store.patchAccount(id,{loggedIn:false,...this.service.cleared,usage:undefined,checkedAt:Date.now(),error:undefined});this.deps.changed()
  }
  remove(id:string):void {
    this.logout(id);this.deps.store.state.accounts=this.deps.store.state.accounts.filter(a=>a.id!==id)
    if(this.deps.store.state.prefs.defaultAccountId===id)this.deps.store.patchPrefs({defaultAccountId:this.deps.store.state.accounts.find(a=>a.loggedIn)?.id})
    this.deps.store.save();this.deps.changed()
  }
  /** The account's model option, refused while its key is being replaced or when the model is not offered. */
  protected launchOption(account:Account,model:string,missing:string):ModelOption {
    this.assertReady(account.id)
    const option=account.models?.find(option=>option.value===model)
    if(!option)throw Error(missing)
    return option
  }
  protected keyFor(id:string):string {this.assertReady(id);return this.deps.vault.get(id)}
  private assertReady(id:string):void {this.account(id);if(this.changingKeys.has(id))throw Error('Attends la vérification de la clé API avant de relancer cette conversation.')}
}

/** The parent environment without any inherited Anthropic credential, gateway or model routing. */
export function scrubbedClaudeEnv(base:NodeJS.ProcessEnv):NodeJS.ProcessEnv {
  const env={...base}
  for(const k of Object.keys(env))if(k.startsWith('ANTHROPIC_') || k.startsWith('CLAUDE_CODE_OAUTH') || ['CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY','CLAUDE_CODE_USE_GATEWAY','CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR','CLAUDE_CODE_REMOTE','NODE_CHANNEL_FD','CLAUDE_CODE_SUBAGENT_MODEL','CLAUDE_CODE_AUTO_COMPACT_WINDOW'].includes(k))delete env[k]
  return env
}
