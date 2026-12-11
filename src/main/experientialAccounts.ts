import {createHash} from 'node:crypto'
import {EXPERIENTIAL_ORIGIN,experientialModels,experientialBalance,experientialLimits,experientialCliModel,experientialContext} from '../shared/experiential'
import {modelEffort} from '../shared/accountModels'
import type {Account} from '../shared/types'
import {ApiKeyAccounts,ModelsUnavailable,scrubbedClaudeEnv,type ApiKeyAccountDeps,type ApiKeyAccountInput,type ApiKeyMetadata} from './apiKeyAccounts'

const keyValue=(value:unknown):string=>{if(typeof value!=='string' || !/^xpl_[a-f0-9]{40}$/.test(value.trim()))throw Error('Utilise une clé API Experiential commençant par xpl_ suivie de 40 caractères hexadécimaux.');return value.trim()}

/** Separate API account, encrypted key and process-only settings. No global auth or provider writes. */
export class ExperientialAccounts extends ApiKeyAccounts {
  private catalogs=new Map<string,{at:number;value:any}>()
  constructor(deps:ApiKeyAccountDeps) {
    super(deps,{provider:'experiential',name:'Experiential',idPrefix:'ex',origin:EXPERIENTIAL_ORIGIN,timeoutMs:20000,maxResponseBytes:24*1024*1024,cleared:{apiBalance:undefined,apiKeyLimits:undefined},statusMessages:{
      401:'Clé API Experiential invalide ou révoquée.',
      403:'Cette clé n’a pas accès à ce service Experiential.',
      429:'Experiential limite temporairement les requêtes. Réessaie plus tard.'
    }})
  }
  protected async metadata(key:string):Promise<ApiKeyMetadata> {
    // Grants are always rechecked. Cache capability metadata briefly, isolated by credential digest.
    const grants=await this.read('/v1/models',key),digest=createHash('sha256').update(key).digest('hex'),cached=this.catalogs.get(digest)
    let catalog=cached && Date.now()-cached.at<300000?cached.value:undefined
    if(!catalog) {
      catalog=await this.read('/api/models?sort=preferred&limit=1000',key)
      if(!Array.isArray(catalog?.models) || !Number.isSafeInteger(catalog.total) || catalog.total>3000)throw Error('Catalogue Experiential incomplet.')
      for(let offset=catalog.models.length;offset<catalog.total;) {
        const next=await this.read(`/api/models?sort=preferred&limit=1000&offset=${offset}`,key)
        if(!Array.isArray(next?.models) || !next.models.length)throw Error('Catalogue Experiential incomplet.')
        catalog.models.push(...next.models);offset+=next.models.length
      }
      this.catalogs.set(digest,{at:Date.now(),value:catalog});while(this.catalogs.size>8)this.catalogs.delete(this.catalogs.keys().next().value!)
    }
    const models=experientialModels(grants,catalog)
    if(!models.length)throw new ModelsUnavailable('Aucun modèle Experiential compatible avec les outils et accessible à cette clé.')
    let apiBalance:Account['apiBalance'],apiKeyLimits:Account['apiKeyLimits']
    const [credits,keyInfo]=await Promise.all([this.read('/api/v1/credits',key).catch(()=>undefined),this.read('/api/v1/key',key).catch(()=>undefined)])
    apiBalance=experientialBalance(credits)
    const id=keyInfo?.data?.hash ?? keyInfo?.data?.id
    const rates=typeof id==='string' && /^[a-f\d-]{36}$/.test(id)?await this.read(`/api/gateway/keys/${id}/limits`,key).catch(()=>undefined):undefined
    apiKeyLimits=experientialLimits(keyInfo,rates)
    return {models,apiBalance,apiKeyLimits}
  }
  create(input:ApiKeyAccountInput):Promise<Account> {
    return this.createAccount(input,keyValue,metadata=>{const model=metadata.models[0];return {defaultModel:model.value,defaultEffort:model.defaultEffort ?? 'high'}})
  }
  protected apply(id:string,metadata:ApiKeyMetadata):void {
    const a=this.account(id),model=metadata.models.find(m=>m.value===a.defaultModel) ?? metadata.models[0]
    const missingFree=a.defaultModel?.endsWith(':free') && !metadata.models.some(m=>m.value===a.defaultModel)
    this.deps.store.patchAccount(id,{...metadata,defaultModel:missingFree?a.defaultModel:model.value,defaultEffort:missingFree?a.defaultEffort:modelEffort({...a,models:metadata.models},model.value,a.defaultEffort ?? 'high'),loggedIn:true,checkedAt:Date.now(),error:missingFree?'La route gratuite choisie n’est plus proposée. Choisis explicitement un autre modèle pour continuer.':undefined,usage:undefined,fastMode:undefined,email:undefined,orgId:undefined,accountUuid:undefined})
  }
  setKey(id:string,value:string):Promise<void> {return this.replaceKey(id,value,keyValue)}
  logout(id:string):void {super.logout(id);this.catalogs.clear()}
  credential(id:string):string {return this.keyFor(id)}
  environment(account:Account,model:string,base:NodeJS.ProcessEnv):NodeJS.ProcessEnv {
    const option=this.launchOption(account,model,'Modèle Experiential indisponible. Vérifie ce compte dans Réglages.')
    const env=scrubbedClaudeEnv(base)
    const native=experientialCliModel(option)
    return {...env,ANTHROPIC_BASE_URL:EXPERIENTIAL_ORIGIN,CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR:'3',ANTHROPIC_MODEL:native,ANTHROPIC_DEFAULT_OPUS_MODEL:native,ANTHROPIC_DEFAULT_SONNET_MODEL:native,ANTHROPIC_DEFAULT_HAIKU_MODEL:native,ANTHROPIC_DEFAULT_FABLE_MODEL:native,CLAUDE_CODE_SUBAGENT_MODEL:native,CLAUDE_CODE_SUBAGENT_MODEL_FORCE:'1',CLAUDE_CODE_MAX_CONTEXT_TOKENS:String(experientialContext(option)),CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}
  }
}
