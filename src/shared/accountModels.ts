import {defaultGeminiModel} from './antigravity'
import {isGrokProvider} from './grok'
import {DEFAULT_EFFORT,DEFAULT_MODEL,PERMISSION_MODES,providerOf,type Prefs,type Account,type Effort,type PermissionMode,type Provider} from './types'

export function providerMode(provider:Provider,mode:PermissionMode):PermissionMode {
  if((provider==='antigravity' || provider==='codex') && mode==='auto')return 'default'
  if(isGrokProvider(provider) && (mode==='acceptEdits' || mode==='plan'))return 'default'
  return mode
}
export function accountMode(account:Account|undefined,mode:PermissionMode):PermissionMode {return providerMode(providerOf(account),mode)}

const PERMISSION_RANK: Record<PermissionMode, number> = {
  plan: 0,
  default: 1,
  acceptEdits: 2,
  auto: 3,
  bypassPermissions: 4
}

export function permissionRank(mode: PermissionMode): number {
  return PERMISSION_RANK[mode] ?? 1
}

export function capPermissionMode(ceiling: PermissionMode, requested: PermissionMode): PermissionMode {
  return permissionRank(requested) <= permissionRank(ceiling) ? requested : ceiling
}

export function permissionModesFor(provider: Provider) {
  return PERMISSION_MODES.filter(option => providerMode(provider, option.value) === option.value)
}

export function defaultAccountMode(account: Account | undefined, prefs: Pick<Prefs, 'defaultMode' | 'antigravityDefaultMode'>): PermissionMode {
  return accountMode(account, account?.provider === 'antigravity' ? prefs.antigravityDefaultMode ?? prefs.defaultMode : prefs.defaultMode)
}

const ASTRA=/^gpt-(\d+(?:\.\d+)*)-astra$/
/** Newest GPT Astra in a ChatGPT catalog (gpt-6.3-astra beats gpt-6.2-astra and gpt-6-astra). */
export function newestAstra(models:readonly {value:string}[]):string|undefined {
  let best:string|undefined,bestVersion:number[]=[]
  for(const {value} of models){
    const version=ASTRA.exec(value)?.[1].split('.').map(Number)
    if(!version)continue
    const length=Math.max(version.length,bestVersion.length)
    let diff=0
    for(let i=0;i<length && !diff;i++)diff=(version[i] ?? 0)-(bestVersion[i] ?? 0)
    if(!best || diff>0){best=value;bestVersion=version}
  }
  return best
}

export function accountModel(account:Account|undefined,claudeDefault=DEFAULT_MODEL):string {
  if (providerOf(account) === 'claude') return claudeDefault
  if (account?.provider === 'antigravity') return defaultGeminiModel(account.models ?? [],account.defaultModel) ?? account.defaultModel ?? ''
  const astra = account?.provider === 'codex' ? newestAstra(account.models ?? []) : undefined
  return astra ?? account?.defaultModel ?? account?.models?.[0]?.value ?? ''
}
export function modelEffort(account:Account|undefined,model:string,value:Effort=DEFAULT_EFFORT):Effort {
  const option=account?.models?.find(option=>option.value===model)
  return !option?.efforts?.length || option.efforts.includes(value)?value:option.defaultEffort ?? option.efforts[0]
}
