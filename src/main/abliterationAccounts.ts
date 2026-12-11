import {ABLITERATION_ORIGIN,abliterationModels,abliterationCliModel,abliterationBalance} from '../shared/abliteration'
import {modelEffort} from '../shared/accountModels'
import type {Account} from '../shared/types'
import {ApiKeyAccounts,ModelsUnavailable,scrubbedClaudeEnv,type ApiKeyAccountDeps,type ApiKeyAccountInput,type ApiKeyMetadata} from './apiKeyAccounts'

const keyValue=(value:unknown):string=> {
  if(typeof value!=='string' || !/^ak_[A-Za-z0-9_-]{8,4096}$/.test(value.trim()))throw Error('Utilise une clé API de projet Abliteration commençant par ak_.')
  return value.trim()
}

export class AbliterationAccounts extends ApiKeyAccounts {
  constructor(deps:ApiKeyAccountDeps) {
    super(deps,{provider:'abliteration',name:'Abliteration',idPrefix:'ab',origin:ABLITERATION_ORIGIN,timeoutMs:15000,maxResponseBytes:512*1024,cleared:{apiBalance:undefined},statusMessages:{
      401:'Clé API Abliteration invalide ou révoquée.',
      403:'Cette clé n’a pas accès au projet ou à ce service Abliteration.',
      402:'Le solde Abliteration est insuffisant. Ajoute des crédits dans sa console.',
      429:'Abliteration limite temporairement les requêtes. Réessaie plus tard.'
    }})
  }
  protected async metadata(key:string):Promise<ApiKeyMetadata> {
    const models=abliterationModels(await this.read('/v1/models',key))
    if(!models.length)throw new ModelsUnavailable('Aucun modèle Abliteration prêt et accessible à cette clé de projet.')
    let apiBalance:Account['apiBalance']
    try {
      apiBalance=abliterationBalance(await this.read('/v1/credits',key))
    }catch { /* Authentication/catalog stay usable when the optional balance service is unavailable. */ }
    return {models,apiBalance}
  }
  create(input:ApiKeyAccountInput):Promise<Account> {
    return this.createAccount(input,keyValue,metadata=>({defaultModel:metadata.models[0].value,defaultEffort:'high'}))
  }
  setKey(id:string,value:string):Promise<void> {return this.replaceKey(id,value,keyValue)}
  protected apply(id:string,metadata:ApiKeyMetadata):void {
    const a=this.account(id),model=metadata.models.find(m=>m.value===a.defaultModel)??metadata.models[0]
    this.deps.store.patchAccount(id,{...metadata,defaultModel:model.value,defaultEffort:modelEffort({...a,models:metadata.models},model.value,a.defaultEffort??'high'),loggedIn:true,checkedAt:Date.now(),error:undefined,usage:undefined,fastMode:undefined,email:undefined,orgId:undefined,accountUuid:undefined})
  }
  environment(account:Account,model:string,base:NodeJS.ProcessEnv):NodeJS.ProcessEnv {
    const option=this.launchOption(account,model,'Ce modèle n’est pas disponible sur ce compte Abliteration. Vérifie le compte dans Réglages.')
    const env=scrubbedClaudeEnv(base)
    // Keep a quarter of the API context free for tool results, the answer and the summary request.
    // Otherwise a gateway can truncate at its context limit and be mistaken for an output-limit error.
    const compactWindow=Math.max(100000,Math.min(Math.floor((option.contextLength ?? 200000)*0.75),1000000))
    return {...env,ANTHROPIC_BASE_URL:ABLITERATION_ORIGIN,ANTHROPIC_AUTH_TOKEN:this.deps.vault.get(account.id),ANTHROPIC_DEFAULT_OPUS_MODEL:abliterationCliModel(option),ANTHROPIC_DEFAULT_SONNET_MODEL:abliterationCliModel(option),ANTHROPIC_DEFAULT_HAIKU_MODEL:abliterationCliModel(option),ANTHROPIC_DEFAULT_FABLE_MODEL:abliterationCliModel(option),CLAUDE_CODE_SUBAGENT_MODEL:abliterationCliModel(option),CLAUDE_CODE_SUBAGENT_MODEL_FORCE:'1',CLAUDE_CODE_MAX_CONTEXT_TOKENS:String(option.contextLength),CLAUDE_CODE_AUTO_COMPACT_WINDOW:String(compactWindow),CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}
  }
}
