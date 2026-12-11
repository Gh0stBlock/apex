import {defaultGeminiModel} from './antigravity'
import {DEFAULT_EFFORT,DEFAULT_MODEL,PERMISSION_MODES,providerOf,type Prefs,type Account,type Effort,type PermissionMode,type Provider} from './types'

export function providerMode(provider:Provider,mode:PermissionMode):PermissionMode {return (provider==='antigravity' || provider==='codex') && mode==='auto'?'default':mode}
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

export function accountModel(account:Account|undefined,claudeDefault=DEFAULT_MODEL):string {
  if (providerOf(account) === 'claude') return claudeDefault
  if (account?.provider === 'antigravity') return defaultGeminiModel(account.models ?? [],account.defaultModel) ?? account.defaultModel ?? ''
  if (account?.provider === 'codex' && account.models?.some(model => model.value === 'gpt-6.2-astra')) return 'gpt-6.2-astra'
  return account?.defaultModel ?? account?.models?.[0]?.value ?? ''
}
export function modelEffort(account:Account|undefined,model:string,value:Effort=DEFAULT_EFFORT):Effort {
  const option=account?.models?.find(option=>option.value===model)
  return !option?.efforts?.length || option.efforts.includes(value)?value:option.defaultEffort ?? option.efforts[0]
}
